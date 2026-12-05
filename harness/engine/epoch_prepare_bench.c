/* Prepare+step+finalize cost of a PK SELECT at a given hotroll epoch.
** Build: gcc -O2 epoch_prepare_bench.c -I<src> -L<dir> -lsqlite3 -o bench
** Run:   LD_LIBRARY_PATH=<dir> ./bench <epoch>     (epoch>0 needs the patched lib) */
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include "sqlite3.h"
static double now(void){ struct timespec t; clock_gettime(CLOCK_MONOTONIC,&t); return t.tv_sec*1e9+t.tv_nsec; }
int main(int argc, char **argv){
  int epoch = argc>1 ? atoi(argv[1]) : 0, i, r, N = 200000;
  sqlite3 *db; sqlite3_stmt *st; char *err = 0; double best = 1e18;
  sqlite3_open(":memory:", &db);
  sqlite3_exec(db, "CREATE TABLE orders(id INTEGER PRIMARY KEY, full_name TEXT);"
    "CREATE TABLE orders__v2(id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT);"
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<1000)"
    " INSERT INTO orders SELECT x, 'A B' FROM c;"
    "INSERT INTO orders__v2 SELECT id, 'A', 'B' FROM orders;", 0, 0, &err);
  if( epoch>0 ){
    char sql[64]; snprintf(sql, sizeof sql, "PRAGMA hotroll_epoch=%d", epoch);
    if( sqlite3_exec(db, sql, 0, 0, &err) ){ fprintf(stderr, "%s\n", err); return 1; }
  }
  const char *q = epoch==2 ? "SELECT first_name FROM orders WHERE id=?" : "SELECT full_name FROM orders WHERE id=?";
  for(r=0; r<5; r++){
    double t0 = now();
    for(i=0; i<N; i++){
      sqlite3_prepare_v2(db, q, -1, &st, 0);
      sqlite3_bind_int(st, 1, 1 + i%1000);
      sqlite3_step(st);
      sqlite3_finalize(st);
    }
    double ns = (now()-t0)/N; if( ns<best ) best = ns;
  }
  printf("{\"lib\":\"%s\",\"epoch\":%d,\"prepareStepFinalizeNsBest\":%.1f}\n", sqlite3_libversion(), epoch, best);
  sqlite3_close(db);
  return 0;
}
