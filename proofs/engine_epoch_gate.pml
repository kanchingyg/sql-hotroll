/*
 * Spin model of the ENGINE-LEVEL quiescence gate (PRAGMA hotroll_epoch in the
 * patched SQLite, engine/sqlite/0001-hotroll-epoch.patch).
 *
 * Two client sessions, each one SQLite connection with its own epoch, share one
 * database that holds v1 ("orders") and v2 ("orders__v2") kept in sync by lens
 * triggers that run inside the writing transaction. An admin process expands the
 * schema (creates v2) at an arbitrary point. Each session nondeterministically
 * begins/commits transactions, reads, writes, leaves a statement running, and
 * tries to promote itself to epoch 2 at arbitrary moments.
 *
 * Checked:
 *   (A) no transaction observes two epochs (snapshot taken under e stays under e);
 *   (B) no schema skew: every request runs at the epoch its client bundle speaks;
 *   (C) epochs are monotone per session, and only reach 2 after v2 exists;
 *   (D) v1 and v2 agree whenever no write transaction is open (lens atomicity);
 *   (E) progress: each session can always finish its work (no deadlock; pan -a).
 *
 * Run:  spin -a engine_epoch_gate.pml && gcc -O2 -o pan pan.c && ./pan -m100000
 * Mutant: spin -DNOGATE -a ... must FAIL assertion (A), showing the gate is needed.
 */

#define N 2

bool v2_exists = false;
byte val_v1 = 0;
byte val_v2 = 0;
bool writer_open = false;          /* SQLite: one writer at a time */

byte epoch[N];                     /* connection epoch: 1 or 2 */
byte bundle[N];                    /* client code epoch */
byte txn[N];                       /* 0 none, 1 BEGIN (deferred, no snapshot), 2 snapshot held, 3 write */
byte txn_epoch[N];                 /* epoch the snapshot was taken under */
byte running[N];                   /* statements left mid-step */
byte done = 0;

inline gate_ok(i) {
#ifdef NOGATE
  true
#else
  (running[i] == 0 && txn[i] <= 1)
#endif
}

inline touch(i) {
  /* first data access of a transaction pins its epoch */
  if
  :: txn[i] <= 1 -> txn_epoch[i] = epoch[i]; if :: txn[i] == 0 -> skip :: else -> txn[i] = 2 fi
  :: else -> assert(txn_epoch[i] == epoch[i])     /* (A) */
  fi
}

inline request(i) {
  assert(bundle[i] == epoch[i]);                  /* (B) the DB serves the bundle's schema */
  touch(i)
}

proctype Admin() {
  atomic { !writer_open -> writer_open = true; v2_exists = true; val_v2 = val_v1; writer_open = false }
}

proctype Session(byte i) {
  byte steps = 0;
  epoch[i] = 1; bundle[i] = 1;
  do
  :: steps < 6 ->
     steps++;
     if
     :: txn[i] == 0 -> txn[i] = 1                              /* BEGIN (deferred) */
     :: txn[i] >= 1 && txn[i] != 3 -> txn[i] = 0              /* COMMIT read txn */
     :: atomic { txn[i] == 3 -> val_v2 = val_v1; txn[i] = 0; writer_open = false }   /* COMMIT write */
     :: request(i)                                             /* read */
     :: atomic { (txn[i] != 0 && txn[i] != 3 && !writer_open) -> request(i); txn[i] = 3; writer_open = true;
                 val_v1 = (val_v1 + 1) % 4; val_v2 = val_v1 }  /* write + lens trigger, same txn */
     :: running[i] == 0 -> running[i] = 1; request(i); if :: txn[i] == 0 -> txn_epoch[i] = epoch[i] :: else -> skip fi
     :: running[i] == 1 -> running[i] = 0                      /* statement reset */
     :: atomic { epoch[i] == 1 && v2_exists ->                 /* PRAGMA hotroll_epoch = 2 */
          if
          :: gate_ok(i) -> epoch[i] = 2; bundle[i] = 2          /* client reloads bundle at the boundary */
          :: else -> skip                                       /* SQLITE_BUSY, retry later */
          fi }
     fi;
     assert(epoch[i] >= 1 && (epoch[i] == 1 || v2_exists))    /* (C) */
  :: else -> break
  od;
  /* drain: finish open work so the run can end */
  running[i] = 0;
  if
  :: atomic { txn[i] == 3 -> val_v2 = val_v1; writer_open = false }
  :: else -> skip
  fi;
  txn[i] = 0;
  done++
}

active proctype LensMonitor() {
  do
  :: atomic { !writer_open -> assert(val_v1 == val_v2) }       /* (D) */
  :: done == N -> break
  od
}

init {
  atomic {
    run Admin();
    run Session(0);
    run Session(1)
  }
}
