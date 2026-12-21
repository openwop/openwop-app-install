#!/bin/sh
# ADR 1253 D4: refuse a prebuilt directory that is not exactly what
# `scripts/prebuilt-image.mjs pack` wrote for THIS commit. Run inside the image
# build (Dockerfile) and by the script's own test.
#
#   prebuilt-verify.sh <dir> <image commit file>
#
# <dir> is the prebuilt directory's contents (the Dockerfile's COPY also drops a
# copy of `Dockerfile` in it). <image commit file> is build-meta/commit.txt, read
# from OUTSIDE <dir>: nothing in the directory can supply the commit it is
# checked against. Exit 0 only when all of these hold:
#   1. <dir> holds PREBUILT_COMMIT, SHA256SUMS, backend-lib/, site-runtime/, and
#      nothing else but an optional Dockerfile;
#   2. PREBUILT_COMMIT equals the image commit, and neither is empty or "unknown";
#   3. under the two output directories there are only regular files and
#      directories (no link, no device);
#   4. the set of files there IS the set SHA256SUMS lists, and every hash matches;
#   5. the two outputs the image needs are there and non-empty.
set -eu
d="${1:?usage: prebuilt-verify.sh <dir> <image commit file>}"
cf="${2:?usage: prebuilt-verify.sh <dir> <image commit file>}"
fail() { echo "prebuilt: REFUSED — $*" >&2; exit 1; }
[ -s "$cf" ] || fail "no image commit at $cf: the image is not stamped (run scripts/write-build-commit.mjs), so a prebuilt output cannot be matched to it"
img="$(tr -d ' \n\r' < "$cf")"
cd "$d" || fail "no directory $d"
# 1. nothing unexpected at the top.
for e in * .[!.]*; do
  [ -e "$e" ] || [ -L "$e" ] || continue
  case "$e" in PREBUILT_COMMIT|SHA256SUMS|backend-lib|site-runtime|Dockerfile) ;; *) fail "unexpected entry $e" ;; esac
done
[ -f PREBUILT_COMMIT ] && [ ! -L PREBUILT_COMMIT ] && [ -s PREBUILT_COMMIT ] || fail "no PREBUILT_COMMIT"
[ -f SHA256SUMS ] && [ ! -L SHA256SUMS ] && [ -s SHA256SUMS ] || fail "no SHA256SUMS"
[ -d backend-lib ] && [ ! -L backend-lib ] || fail "no backend-lib directory"
[ -d site-runtime ] && [ ! -L site-runtime ] || fail "no site-runtime directory"
# 2. the commit.
pre="$(tr -d ' \n\r' < PREBUILT_COMMIT)"
[ -n "$pre" ] && [ "$pre" != unknown ] || fail "PREBUILT_COMMIT is empty or unknown"
[ "$pre" = "$img" ] || fail "built for commit $pre, but this image is commit $img (a prebuilt/ directory left by another deploy?)"
# 3. only regular files and directories.
odd="$(find backend-lib site-runtime ! -type f ! -type d | head -1)"
[ -z "$odd" ] || fail "$odd is not a regular file or directory"
# 4. the same SET of paths (so a repeated line cannot hide an extra file), then every hash.
listed="$(sed 's/^[0-9a-f]*  //' SHA256SUMS | LC_ALL=C sort)"
present="$(find backend-lib site-runtime -type f | LC_ALL=C sort)"
[ "$listed" = "$present" ] || fail "the files present are not the files SHA256SUMS lists"
if command -v sha256sum >/dev/null 2>&1; then sum() { sha256sum "$@"; }; else sum() { shasum -a 256 "$@"; }; fi
n=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  want="${line%% *}"; f="${line#*  }"
  got="$(sum "$f")"; got="${got%% *}"
  [ "$got" = "$want" ] || fail "hash mismatch for $f"
  n=$((n + 1))
done < SHA256SUMS
# 5. what the image runs.
[ -s backend-lib/index.js ] || fail "no backend-lib/index.js"
[ -s site-runtime/manifest.json ] || fail "no site-runtime/manifest.json"
echo "prebuilt: verified $n files for commit $pre"
