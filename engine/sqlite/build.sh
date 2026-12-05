#!/usr/bin/env bash
# Build SQLite 3.54.1 with the SQ-HotRoll engine patch (PRAGMA hotroll_epoch).
# Output: engine/sqlite/build/{libsqlite3.so,sqlite3}. Needs curl, unzip, gcc, make, tclsh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
VER=3540100
SHA256=387e7f6cad4797b17848c07d453dc6606917bb356a6cfe5a3abafd38c240c71b
WORK="$HERE/build"
mkdir -p "$WORK"
cd "$WORK"
if [ ! -d "sqlite-src-$VER" ]; then
  curl -sSfL -o "sqlite-src-$VER.zip" "https://www.sqlite.org/2026/sqlite-src-$VER.zip"
  echo "$SHA256  sqlite-src-$VER.zip" | sha256sum -c -
  unzip -q "sqlite-src-$VER.zip"
  (cd "sqlite-src-$VER" && patch -p1 < "$HERE/0001-hotroll-epoch.patch")
fi
mkdir -p obj
cd obj
if [ ! -f Makefile ]; then
  "../sqlite-src-$VER/configure" --enable-shared CFLAGS="-O2 -DSQLITE_ENABLE_HOTROLL" > configure.log
fi
make -j"$(nproc)" sqlite3 libsqlite3.so > make.log
cp libsqlite3.so sqlite3 "$WORK/"
echo "built $WORK/libsqlite3.so"
