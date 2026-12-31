#!/usr/bin/env bash
# ADR 0991 — behaviour test for the cross-machine release bus.
#
# A fake `gcloud` (objects + generations in a temp dir, offline) proves:
#   - a 412 on queue.json re-reads and retries; a 412 that never ends gives up
#     at the deadline as `unavailable`, exit 0;
#   - events are create-only (`--if-generation-match=0`);
#   - an unavailable bus (auth error, a hung gcloud, no gcloud at all) prints
#     `release-bus: unavailable` and exits 0; OPENWOP_RELEASE_BUS=off calls nothing;
#   - an expired lease reads STALE and is never warned about; a live lease from
#     ANOTHER host is warned about; our own is not;
#   - the shell hook chains onto an existing EXIT trap and never changes the
#     caller's exit status (the deploy.sh / publish-evidence.sh shape);
#   - merge-train.sh's exit status is the same with the bus working, failing,
#     hung or off, green and red, and the train lock is still released.
#
# D9, the per-target deploy queue (user decision 2026-10-27):
#   - deploys to DIFFERENT targets both proceed at once; to the SAME target the
#     second queues and proceeds once the first releases, FIFO;
#   - two simultaneous acquirers on one target: exactly one goes first;
#   - a STALE lease never blocks; the max wait proceeds with a WARN; an
#     unavailable bus proceeds; a 412 storm keeps queueing (busy, not down);
#   - the parent exemption is an exact id; a pre-targets deploy lease counts as
#     the app's own backend; production is per target and keeps the legacy key;
#   - warn-others --targets is a WARN only for a shared target, INFO otherwise.
#
# Red when (each sabotage-witnessed): `notes --for` stops filtering by recipient;
# status prints a note without its text; the secret guard is skipped; updateQueue stops retrying on 412; publish
# drops `--if-generation-match=0`; the mjs throws past main(); isLive ignores
# leaseUntil; release_bus_hold replaces the EXIT trap instead of chaining; the
# hook calls `exit`; renew is missing, shortens a lease or revives a released one;
# release_bus_hold stops renewing while the caller runs (6 red on main's lib).
# Also red when a timed-out gcloud's process group is not killed: its worker
# pool outlives it (1 red with the group kill removed, 2026-12-02).
# Failure packets: red when the credential scan is skipped or covers only log.txt (a
# packet with a secret is uploaded), when the excerpt keeps every line, or when
# failure-show accepts a path-shaped id.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/release-bus.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
# Here-strings, never `printf | grep -q`: under pipefail an early grep exit EPIPEs the printf.
has() { if grep -q -- "$2" <<< "$1"; then ok "$3"; else bad "$3 (no '$2' in: $(head -3 <<< "$1" | tr '\n' ' '))"; fi; }
hasnt() { if grep -q -- "$2" <<< "$1"; then bad "$3 (found '$2')"; else ok "$3"; fi; }

# ── the fake gcloud ──────────────────────────────────────────────────────────
BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/gcloud" <<'FAKE'
#!/usr/bin/env node
// Fake `gcloud storage` over a directory: <dir>/<object> holds the body,
// <dir>/<object>.gen the generation. Modes via env (FAKE_GCLOUD_MODE):
//   unauth — every call fails like a missing login;  hang — sleeps 60 s.
// FAKE_GCLOUD_412=N — the first N conditional writes to queue.json fail 412.
const fs = require('fs'); const path = require('path');
const dir = process.env.FAKE_GCS; const log = process.env.FAKE_GCLOUD_LOG;
const argv = process.argv.slice(2);
if (log) fs.appendFileSync(log, argv.join(' ') + '\n');
// FAKE_GCLOUD_DOWN=<file>: unauth while <file> exists (a bus that drops mid-wait).
// FAKE_GCLOUD_FAIL_N=N: the first N calls fail unauth, then the bus answers.
let mode = process.env.FAKE_GCLOUD_MODE || '';
if (process.env.FAKE_GCLOUD_DOWN && fs.existsSync(process.env.FAKE_GCLOUD_DOWN)) mode = 'unauth';
if (process.env.FAKE_GCLOUD_FAIL_N) {
  const cf = path.join(dir, '.failcount'); const used = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
  if (used < Number(process.env.FAKE_GCLOUD_FAIL_N)) { fs.writeFileSync(cf, String(used + 1)); mode = 'unauth'; }
}
if (mode === 'orphan') {
  // gcloud storage's worker pool (resource_tracker + spawn workers): a child in
  // gcloud's process group that ignores TERM/HUP and outlives its parent.
  const { spawn } = require('child_process');
  const c = spawn('/bin/sh', ['-c', 'trap "" TERM HUP; echo $$ > "$FAKE_ORPHAN_PID"; exec sleep 41'], { stdio: 'ignore' });
  c.unref();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); process.exit(0);
}
// FAKE_GCLOUD_HANG_N=N: the first N calls hang (a slow bus), then it answers.
if (process.env.FAKE_GCLOUD_HANG_N) {
  const cf = path.join(dir, '.hangcount'); const used = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
  if (used < Number(process.env.FAKE_GCLOUD_HANG_N)) { fs.writeFileSync(cf, String(used + 1)); mode = 'hang'; }
}
if (mode === 'hang') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); process.exit(0); }
if (mode === 'unauth') { process.stderr.write('ERROR: (gcloud.storage) You do not currently have an active account selected.\n'); process.exit(1); }
const args = argv.filter((a) => a !== '--quiet');
if (args[0] !== 'storage') { process.stderr.write('fake: only storage\n'); process.exit(2); }
const obj = (url) => { const m = /^gs:\/\/[^/]+\/(.+)$/.exec(url); return m ? m[1] : null; };
const file = (o) => path.join(dir, o.replace(/\//g, '__'));
const gen = (o) => (fs.existsSync(file(o) + '.gen') ? fs.readFileSync(file(o) + '.gen', 'utf8').trim() : null);
const sub = args[1];
if (sub === 'objects' && args[2] === 'describe') {
  const o = obj(args[3]); const g = gen(o);
  if (!g) { process.stderr.write('ERROR: 404 not found\n'); process.exit(1); }
  process.stdout.write(g + '\n'); process.exit(0);
}
if (sub === 'cat') {
  let out = '';
  for (const url of args.slice(2)) {
    const [u, want] = url.split('#'); const o = obj(u); const g = gen(o);
    if (!g || (want && want !== g)) { process.stderr.write(`ERROR: 404 ${url}\n`); process.exit(1); }
    out += fs.readFileSync(file(o), 'utf8');
  }
  process.stdout.write(out); process.exit(0);
}
if (sub === 'ls') {
  const prefix = obj(args[2]).replace(/\*+$/, '');
  const names = fs.readdirSync(dir).filter((f) => !f.endsWith('.gen')).map((f) => f.replace(/__/g, '/')).filter((n) => n.startsWith(prefix)).sort();
  process.stdout.write(names.map((n) => `gs://bucket/${n}`).join('\n') + (names.length ? '\n' : '')); process.exit(0);
}
if (sub === 'cp') {
  const src = args[2]; const o = obj(args[3]);
  const m = args.find((a) => a.startsWith('--if-generation-match='));
  const want = m ? m.split('=')[1] : null;
  // A conditional write is atomic in GCS; make it atomic here too, or two
  // concurrent acquirers could both pass the generation check (D9's test).
  const lk = path.join(dir, '.lock');
  if (want !== null) { for (;;) { try { fs.mkdirSync(lk); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } } process.on('exit', () => { try { fs.rmdirSync(lk); } catch {} }); }
  const cur = gen(o);
  if (o === 'queue.json' && want !== null) {
    const n = Number(process.env.FAKE_GCLOUD_412 || 0); const cf = path.join(dir, '.412count');
    const used = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
    if (used < n) { fs.writeFileSync(cf, String(used + 1)); process.stderr.write('ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.\n'); process.exit(1); }
  }
  if (want !== null && (want === '0' ? cur !== null : cur !== want)) { process.stderr.write('ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.\n'); process.exit(1); }
  fs.copyFileSync(src, file(o)); fs.writeFileSync(file(o) + '.gen', String(Date.now() * 1000 + Math.floor(Math.random() * 1000)));
  process.exit(0);
}
process.stderr.write('fake: unhandled ' + args.join(' ') + '\n'); process.exit(2);
FAKE
chmod +x "$BIN/gcloud"

fresh() {
  rm -rf "$TMP/gcs"; mkdir -p "$TMP/gcs"; : > "$TMP/calls"
  local empty='{"version":1,"slots":[],"active":[],"production":{}}'
  printf '%s\n' "${1:-$empty}" > "$TMP/gcs/queue.json"
  echo 1000 > "$TMP/gcs/queue.json.gen"
}
BUS() { PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_LOG="$TMP/calls" OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_HOST="${HOSTN:-hosta}" \
  node "$ROOT/scripts/lib/release-bus.mjs" "$@" 2>&1; }
Q() { node -e 'const q=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(eval(process.argv[2]))' "$TMP/gcs/queue.json" "$1"; }

echo "▶ release bus"

# ── claim, 412 retry, release, production ───────────────────────────────────
fresh
out="$(FAKE_GCLOUD_412=1 BUS claim --id g1 --kind gate --prs 5,6 --base abc --tree def; echo "rc=$?")"
has "$out" "claimed gate g1 (after 1 retry)" "a 412 on queue.json re-reads and retries"
check "$(Q 'q.active.map(e=>e.id+":"+e.kind+":"+e.prs.join("+")+":"+e.host).join()')" "g1:gate:5+6:hosta" "the claim landed once, with host, kind and PRs"
check "$(Q 'Date.parse(q.active[0].leaseUntil)-Date.parse(q.active[0].startedAt)')" "5400000" "a gate's lease is twice its typical 45 minutes"
out="$(BUS release --id g1)"; check "$(Q 'q.active.length')" "0" "release removes the entry"
BUS set-production --commit 0123456789abcdef --revision rev-9 >/dev/null
check "$(Q 'q.production.commit+" "+q.production.revision')" "0123456789abcdef rev-9" "set-production records commit and revision"
fresh
out="$(FAKE_GCLOUD_412=999 OPENWOP_RELEASE_BUS_TIMEOUT_MS=4000 BUS claim --id g2 --kind gate; echo "rc=$?")"
has "$out" "release-bus: unavailable (" "a 412 that never ends gives up at the deadline"
has "$out" "rc=0" "  ...and still exits 0"
check "$([ "$(grep -c 'queue.json --if-generation-match' "$TMP/calls")" -gt 1 ] && echo retried || echo once)" "retried" "  ...after re-reading and retrying"

# ── events are create-only ───────────────────────────────────────────────────
fresh
out="$(BUS publish '{"kind":"gate","phase":"start","prs":"7"}')"
has "$out" "published gate start" "publish writes an event"
has "$(cat "$TMP/calls")" "events/.*--if-generation-match=0" "  ...create-only (--if-generation-match=0)"
out="$(BUS status --minutes 10)"
has "$out" "hosta gate start #7" "status lists the recent event"

# ── notes (user rule 2026-10-27): any session may post to and read from any other ──
fresh
out="$(NOTE_FROM=d8 BUS note --to openwop-app-b7 --re 5295 'please re-run your train after 109b')"
has "$out" "note sent to openwop-app-b7 \[5295\]" "a note is posted"
NOTE_FROM=14 BUS note --to '*' --re slot-115 'slot 115 starts in 10 min' >/dev/null
NOTE_FROM=14 BUS note --to someone-else --re 1 'not for b7' >/dev/null
out="$(BUS notes --for openwop-app-b7@davids-macbook-air --minutes 10)"
has "$out" "2 note(s)" "notes --for reads notes to that session (with or without @host) and to everyone"
has "$out" "d8@hosta -> openwop-app-b7 \[5295\] please re-run your train after 109b" "  ...with from, to, re and text"
hasnt "$out" "not for b7" "  ...never a note to someone else"
# A long window is listed by UTC day, not by hour: each listing starts gcloud
# (~1 s) inside a 10 s budget, so 16 hourly listings for 15 hours never finished
# (2026-12-19). Plant a note 10 hours old and read it back in at most 2 listings.
old=$(node -e 'const d=new Date(Date.now()-10*3600e3);console.log(d.toISOString().replace(/[-:]/g,"").replace(/\.\d+Z$/,"Z"))')
printf '%s\n' '{"kind":"note","host":"hostc","from":"old@hostc","to":"*","re":"old-1","text":"ten hours old"}' > "$TMP/gcs/events__${old}-hostc-abc123.json"
echo 1 > "$TMP/gcs/events__${old}-hostc-abc123.json.gen"
: > "$TMP/calls"
out="$(BUS notes --minutes 900)"
has "$out" "ten hours old" "notes --minutes 900 reads a note 10 hours old"
check "$(grep -c 'storage ls' "$TMP/calls" | tr -d ' ')" "$(node -e 'const a=new Date(Date.now()-900*60e3).toISOString().slice(0,10),b=new Date(Date.now()+3600e3).toISOString().slice(0,10);console.log(a===b?1:2)')" "  ...in one listing per UTC day, not one per hour"
: > "$TMP/calls"
out="$(BUS notes --minutes 60)"
has "$out" "slot 115 starts in 10 min" "notes --minutes 60 still reads a fresh note"
check "$([ "$(grep -c 'storage ls' "$TMP/calls")" -le 2 ] && echo few || echo many)" "few" "  ...in at most 2 listings"
out="$(BUS status --minutes 10)"
has "$out" "note .*14@hosta -> \* \[slot-115\] slot 115 starts in 10 min" "status prints a note's from, to and text"
# ADR 0991 D10: a role address is for the role holder on THAT machine only.
NOTE_FROM=hyvefloor BUS note --to release-manager@hosta --re relay-1 'relay this to deck-4a' >/dev/null
NOTE_FROM=hyvefloor HOSTN=hostb BUS note --to release-manager@hostb --re relay-2 'for the other machine' >/dev/null
NOTE_FROM=hyvefloor BUS note --to release-manager --re relay-3 'every release manager' >/dev/null
out="$(BUS notes --for openwop-app-76,release-manager --minutes 10)"
has "$out" "relay this to deck-4a" "notes --for release-manager reads the role address for this host"
has "$out" "every release manager" "  ...and the role with no host"
hasnt "$out" "for the other machine" "  ...never another host's release manager"
out="$(BUS notes --for deck-4a --minutes 10)"
hasnt "$out" "relay this to deck-4a" "  ...and a role address is not a session name"
for secret in 'key sk-abcdefghijklmnopqrstuvwxyz0123' 'dsn postgres://app:hunter2@10.0.0.5:5432/db' '-----BEGIN RSA PRIVATE KEY-----'; do
  n_before=$(ls "$TMP/gcs" | grep -c '^events__.*json$')
  out="$(BUS note --to '*' --re x -- "$secret")"
  n_after=$(ls "$TMP/gcs" | grep -c '^events__.*json$')
  check "$(grep -c 'NOT sent' <<< "$out")/$((n_after - n_before))" "1/0" "a note that looks like a secret is NOT sent (${secret:0:12}…)"
done
out="$(BUS note --to '*' --re x)"
has "$out" "note needs --to" "a note without text is refused, not sent empty"
out="$(FAKE_GCLOUD_MODE=unauth BUS note --to '*' --re x hello; echo "rc=$?")"
has "$out" "unavailable" "an unreachable bus: the note is unavailable"
has "$out" "rc=0" "  ...exit 0"

# ── failure packets (ADR 0991 amendment 2026-12-10): the evidence reaches other machines ──
fresh
FLOG="$TMP/train.log"
{ printf '\033[1m▶ backend: vitest\033[0m \033[2m[+12s]\033[0m\n'
  for i in $(seq 1 400); do echo "noise line $i"; done
  printf '\033[31m FAIL  test/widget.test.ts > erases the creator\033[0m\n'
  echo "AssertionError: expected 'x' to be 'y'"
  printf 'an OSC title \033]0;evil\007 and a bell \007 here\n'
  for i in $(seq 1 400); do echo "after line $i"; done; } > "$FLOG"
echo '{"id":"backend-abc","lane":"backend"}' > "$TMP/red-backend-abc.json"
out="$(BUS failure-put --repo openwop-app --prs 6645,6644 --kind red --log "$FLOG" --attach "$TMP/red-backend-abc.json")"
id="$(sed -n 's/^release-bus: failure packet \([^ ]*\) gs:.*/\1/p' <<< "$out")"
has "$id" "^openwop-app/[0-9T]*Z-hosta-red-6645$" "failure-put names the packet <repo>/<UTC>-<host>-<kind>-<pr>"
show="$(BUS failure-show "$id")"
has "$show" "FAIL  test/widget.test.ts > erases the creator" "the packet carries the failing test line, ANSI stripped"
hasnt "$show" $'\033' "  ...with no escape codes at all (CSI or OSC)"
hasnt "$show" $'\007' "  ...and no other control characters"
has "$show" "after line 400" "  ...and the log's tail"
hasnt "$show" "noise line 50$" "  ...but not every line far from a failure"
has "$show" '"step": "backend: vitest"' "meta.json names the gate step the failure sits under"
has "$show" '"prs": \['  "meta.json records the PRs"
has "$show" "red-backend-abc.json" "the Tracegate red packet is attached"
has "$(cat "$TMP/calls")" "failures/.*--if-generation-match=0" "packets are create-only"
out="$(BUS failures --repo openwop-app)"
has "$out" "1 failure packet(s)" "failures lists the packet"
has "$out" "$id" "  ...by its id"
out="$(BUS failure-fetch "$id" --to "$TMP/fetched")"
check "$(ls "$TMP/fetched/$id" | sort | paste -sd, -)" "log.txt,meta.json,red-backend-abc.json" "failure-fetch writes every file locally"
out="$(BUS failure-show '../../queue.json'; echo "rc=$?")"
has "$out" "not a packet id" "a path-shaped id is refused"
has "$out" "rc=0" "  ...exit 0"
out="$(FAKE_GCLOUD_MODE=unauth BUS failure-put --repo r --log "$FLOG"; echo "rc=$?")"
has "$out" "unavailable" "an unreachable bus: failure-put is unavailable"
has "$out" "rc=0" "  ...exit 0"
out="$(BUS failure-put --repo r --log "$TMP/nope.log"; echo "rc=$?")"
has "$out" "cannot read" "a missing log is reported, not uploaded"
# A credential-shaped file WITHHOLDS THE WHOLE PACKET: never redact-and-upload (review-lane
# block on #6727). Built by concatenation so this file carries no live-looking literal.
a24=$(printf 'a%.0s' $(seq 1 24)); h64=$(printf '0f%.0s' $(seq 1 32))
for secret in "postgres://app:hunter2@10.0.0.5:5432/db" "postgresql://:pw1234@db.internal/x" \
  "Authorization: Bearer ${a24}" "Authorization: Basic ${a24}" "ey""J${a24}.ey""J${a24}.sig${a24}" \
  "ya""29.${a24}" "wh""sec_${a24}" "PG""PASSWORD=${a24}" "OPENWOP_BOOT_""SECRETS=${a24}" "api: GITHUB_TO""KEN: ${a24}" \
  "$(printf 'K+/%.0s' $(seq 1 25))" "    $(printf 'K+/%.0s' $(seq 1 25))" "pass""word: '${a24}'" "client_""secret=${a24}" \
  "GET /cb?access_""token=${a24}&x=1" "{\"to""ken\":\"${a24}\"}" "x-api-""key: ${a24}" "DB_PA""SS=${a24}" \
  "github_""pat_${a24}${a24}" "gl""pat-${a24}" "np""m_${a24}${a24}" "1""//${a24}" \
  "https://${a24}@github.com/o/r.git" "Cookie: session=${a24}" "Set-Cookie: sid=${a24}; HttpOnly" \
  "{\"env\":\"STRIPE_API_""KEY=\\\"${a24}\\\"\"}" "https://hooks.sl""ack.com/services/T000/B000/${a24}" \
  "OPENWOP_BYOK_ENCRYPTION_""KEY=${h64}" "OPENWOP_PII_HASH_""KEY=${h64}" "OPENWOP_AP2_SIGNING_""KEY: ${h64}" \
  "h""f_${a24}" "r""8_${a24}" "xa""i-${a24}"; do
  fresh
  SLOG="$TMP/secret.log"; { cat "$FLOG"; echo "$secret"; } > "$SLOG"
  out="$(BUS failure-put --repo openwop-app --prs 1 --log "$SLOG"; echo "rc=$?")"
  check "$(grep -c 'WITHHELD' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^failures__')" "1/0" "a credential in the log withholds the whole packet (${secret:0:14}…)"
done
# ...but an ordinary log still uploads: counts, booleans and placeholders are not secrets.
fresh
OK_LOG="$TMP/ok.log"; { cat "$FLOG"; echo "maxTo""kens: 128000"; echo "pass""word: undefined"; echo " Tests  28933 passed | 13 expected fail";
  echo "remote https://git@github.com/o/r.git"; echo "cookie name"; echo "sha256 ${h64}"; echo "tree hash: ${h64}"; echo "signingKey: undefined"; echo "1// short";
  echo "api_""key: <your-key>"; echo "integrity sha512-$(printf 'K+/%.0s' $(seq 1 25))"; } > "$OK_LOG"
out="$(BUS failure-put --repo openwop-app --prs 1 --log "$OK_LOG")"
has "$out" "failure packet openwop-app/" "a log with token counts, placeholders and an integrity hash still uploads (no false withhold)"
fresh
SATT="$TMP/red-secret.json"; echo "{\"env\":\"STRIPE_API_""KEY=sk_""live_${a24}\"}" > "$SATT"
out="$(BUS failure-put --repo openwop-app --prs 1 --log "$FLOG" --attach "$SATT"; echo "rc=$?")"
check "$(grep -c 'WITHHELD.*red-secret.json' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^failures__')" "1/0" "a credential in an ATTACHMENT withholds the whole packet, log.txt too"
has "$out" "rc=0" "  ...exit 0"
# A secret on the far side of the size cap is never split into a shape the scan misses.
fresh
pad=$(printf 'p%.0s' $(seq 1 4000))
BIG="$TMP/big.log"; { echo " FAIL  x"; for i in $(seq 1 400); do echo "$i $pad"; done; echo "PG""PASSWORD=${a24}"; } > "$BIG"
out="$(BUS failure-put --repo openwop-app --prs 1 --log "$BIG")"
check "$(grep -c 'WITHHELD' <<< "$out")" "1" "a log over the 1 MB cap is cut on whole lines, so its last-line secret still withholds it"
fresh
{ echo " FAIL  x"; for i in $(seq 1 400); do echo "$i $pad"; done; } > "$BIG"
id="$(BUS failure-put --repo openwop-app --prs 1 --log "$BIG" | sed -n 's/^release-bus: failure packet \([^ ]*\) gs:.*/\1/p')"
has "$(BUS failure-show "$id")" "truncated: the first [0-9]* lines dropped" "  ...and a clean capped log uploads, marked truncated"
# bus-report-issue.sh (what drain, heartbeat and deploy-queued call, headless) links the packet.
fresh
RI() { PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_HOST=hosta OPENWOP_CFG_DIR="$TMP/cfg" \
  OPENWOP_FAILURE_RED_MIN=0 OPENWOP_SESSION_NAME=drain bash "$ROOT/scripts/bus-report-issue.sh" "$@" 2>&1; }
RI openwop-app "6645 6644" "$FLOG" --kind red >/dev/null
ev="$(cat "$TMP"/gcs/events__*)"
has "$ev" '"re":"pr-issue:openwop-app#6645"' "bus-report-issue posts the pr-issue note"
has "$ev" 'packet: openwop-app/[0-9T]*Z-hosta-red-6645' "  ...linking the uploaded packet"
has "$ev" 'failure-show openwop-app/' "  ...with the command that reads it"
check "$(ls "$TMP/gcs" | grep -c '^failures__openwop-app__.*__meta.json$')" "1" "  ...and the packet is on the bus"
fresh
OPENWOP_FAILURE_PACKETS=off RI openwop-app 6645 "$FLOG" >/dev/null
check "$(ls "$TMP/gcs" | grep -c '^failures__')/$(cat "$TMP"/gcs/events__* | grep -c 'pr-issue')" "0/1" "OPENWOP_FAILURE_PACKETS=off: the note alone, no packet"
fresh
FAKE_GCLOUD_MODE=unauth RI openwop-app 6645 "$FLOG" >/dev/null; rc=$?
check "$rc" "0" "an unreachable bus never fails bus-report-issue"
fresh
RI openwop-app 6645 "$SLOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__*)"
check "$(ls "$TMP/gcs" | grep -c '^failures__')" "0" "bus-report-issue on a credential-shaped log uploads no packet"
has "$ev" 'packet: withheld' "  ...and its note says the packet was withheld"
hasnt "$ev" "${a24}" "  ...and carries no part of the secret"
# The secret ON a FAIL line, the one the note quotes (review-lane on #6727 at c42c525ace).
FSLOG="$TMP/fail-secret.log"; { cat "$FLOG"; echo " FAIL  test/auth.test.ts > rejects ya""29.${a24}"; } > "$FSLOG"
fresh
RI openwop-app 6645 "$FSLOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(ls "$TMP/gcs" | grep -c '^failures__')/$(grep -c 'pr-issue' <<< "$ev")" "0/1" "a token on a FAIL line: no packet, and the note is still sent"
hasnt "$ev" "${a24}" "  ...and the note does not quote the token"
has "$ev" 'failure lines withheld' "  ...it says the failure lines were withheld"
fresh
OPENWOP_FAILURE_PACKETS=off RI openwop-app 6645 "$FSLOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(grep -c 'pr-issue' <<< "$ev")" "1" "packets off, a token on a FAIL line: the note is still sent"
hasnt "$ev" "${a24}" "  ...without the token"
fresh
out="$(BUS note --to '*' --re x -- "rejects ya""29.${a24}")"
check "$(grep -c 'NOT sent' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^events__')" "1/0" "every note now uses the packet scan (a ya29. token is not sent)"

# A token SPLIT by a non-SGR escape — ya29.\e[K… (review-lane on #6727 at 6602a963a7).
# The shell sed strips only SGR (…m) sequences; \e[K survives into the detail, the raw
# scan misses the interrupted token, and every terminal reassembles it on display.
ESLOG="$TMP/esc-secret.log"; { cat "$FLOG"; printf ' FAIL  test/auth.test.ts > rejects ya29.%s[K%s\n' "$(printf '\033')" "${a24}"; } > "$ESLOG"
for pk in on off; do
  fresh
  if [ "$pk" = off ]; then OPENWOP_FAILURE_PACKETS=off RI openwop-app 6645 "$ESLOG" >/dev/null; else RI openwop-app 6645 "$ESLOG" >/dev/null; fi
  ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
  check "$(grep -c 'pr-issue' <<< "$ev")" "1" "packets $pk, an escape-split token on a FAIL line: the note is still sent"
  hasnt "$ev" "${a24}" "  ...without the token"
  hasnt "$ev" "${a24:0:12}" "  ...and without even its prefix"
  has "$ev" 'failure lines withheld' "  ...it says the failure lines were withheld"
done
fresh
out="$(BUS note --to '*' --re x -- "$(printf 'rejects ya29.\033[K%s' "${a24}")")"
check "$(grep -c 'NOT sent' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^events__')" "1/0" "note() scans the escape-cleaned text too (an escape-split token is not sent)"
fresh
out="$(BUS note --to '*' --re x -- "$(printf 'plain note \033[1min bold\033[0m end')")"
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
has "$ev" 'plain note in bold end' "a note publishes escape-cleaned (no control characters on the bus)"
hasnt "$ev" '\\u001b' "  ...no raw escapes in the event json"
# Truncation is no guard: scan runs BEFORE cut -c1-220, so a token across the cut is caught whole.
# The padding puts ya29. at column ~207: cut -c1-220 would leak a 13-character prefix of it.
pad30=$(printf 'x%.0s' $(seq 1 30))
pad10=$(printf 'x%.0s' $(seq 1 10))
LSLOG="$TMP/long-secret.log"; { cat "$FLOG"; echo " FAIL  test/auth.test.ts > rejects the thing ${pad30}${pad30}${pad30}${pad30}${pad30}${pad10} ya29.${a24}"; } > "$LSLOG"
fresh
OPENWOP_FAILURE_PACKETS=off RI openwop-app 6645 "$LSLOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(grep -c 'pr-issue' <<< "$ev")" "1" "a token across the cut: the note is still sent"
hasnt "$ev" 'ya29' "  ...and carries no token prefix from before the cut"
has "$ev" 'failure lines withheld' "  ...the lines were scanned whole and withheld"
# scan itself, as a shell-facing contract: ok/FAIL on stdout, raw and cleaned stdin.
out="$(printf 'noise only\n' | BUS scan)"
has "$out" 'scan ok' "scan passes clean stdin"
out="$(printf 'x ya29.%s y\n' "${a24}" | BUS scan)"
has "$out" 'scan FAIL (google-oauth)' "scan fails a credential shape, naming it"
out="$(printf 'x ya29.\033[K%s y\n' "${a24}" | BUS scan)"
has "$out" 'scan FAIL' "scan catches the escape-split token"
check "$(printf 'password: undefined\n' | BUS scan)" "release-bus: scan ok" "scan passes a placeholder (no false positive)"

# Round 4 (review-lane at 67c415c745): non-CSI escapes — charset designates (\e(B, which
# tput sgr0 emits before \e[m) and single-byte Fs (\e7 \e8 \e= \e>) split a token in the
# raw bytes but vanish on display.
for esc in '\033(B' '\0337' '\033=' '\033>' '\033)0'; do
  out="$(printf "x ya29.${esc}%s y\n" "${a24}" | BUS scan)"
  has "$out" 'scan FAIL' "scan catches the token split by a non-CSI escape (${esc})"
done
fresh
out="$(BUS note --to '*' --re x -- "$(printf 'rejects ya29.\033(B%s' "${a24}")")"
check "$(grep -c 'NOT sent' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^events__')" "1/0" "note() refuses a token split by a charset escape"
fresh
out="$(BUS note --to '*' --re x -- "$(printf 'rejects ya2\03379.%s' "${a24}")")"
check "$(grep -c 'NOT sent' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^events__')" "1/0" "note() refuses a token split by an Fs escape inside it"
# ...and the same split on a FAIL line in a log, through bus-report-issue with packets off.
ES4LOG="$TMP/esc4-secret.log"; { cat "$FLOG"; printf ' FAIL  test/auth.test.ts > rejects ya29.\033(B%s\n' "${a24}"; } > "$ES4LOG"
fresh
OPENWOP_FAILURE_PACKETS=off RI openwop-app 6645 "$ES4LOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(grep -c 'pr-issue' <<< "$ev")" "1" "charset-split token on a FAIL line (packets off): the note is still sent"
hasnt "$ev" "${a24:0:12}" "  ...without the token"
has "$ev" 'failure lines withheld' "  ...the lines were withheld"

# Round 5 (review-lane on #6727 at 3b4f5ea4c6): Unicode invisible characters — the C1
# range (U+0080–U+009F) and format characters (Cf: U+00AD soft hyphen, U+200B zero-width
# space, bidi marks) split a token in the raw bytes but render as nothing on display.
zwsp=$(printf '\xe2\x80\x8b')   # U+200B
shy=$(printf '\xc2\xad')       # U+00AD
nel=$(printf '\xc2\x85')       # U+0085 (C1)
for inv in "$zwsp" "$shy" "$nel"; do
  out="$(printf "x ya29.${inv}%s y\n" "${a24}" | BUS scan)"
  has "$out" 'scan FAIL' "scan catches the token split by an invisible unicode char"
done
fresh
out="$(BUS note --to '*' --re x -- "$(printf 'rejects ya29.%s%s' "$zwsp" "${a24}")")"
check "$(grep -c 'NOT sent' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^events__')" "1/0" "note() refuses a token split by a zero-width space"
fresh
UILOG="$TMP/uni-secret.log"; { cat "$FLOG"; printf ' FAIL  test/auth.test.ts > rejects ya29.%s%s\n' "$shy" "${a24}"; } > "$UILOG"
RI openwop-app 6645 "$UILOG" >/dev/null
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(grep -c 'pr-issue' <<< "$ev")" "1" "soft-hyphen-split token on a FAIL line: the note is still sent"
hasnt "$ev" "${a24:0:12}" "  ...without the token"
has "$ev" 'failure lines withheld' "  ...the lines were withheld"
fresh
out="$(BUS failure-put --repo openwop-app --prs 1 --log "$UILOG"; echo "rc=$?")"
check "$(grep -c 'WITHHELD' <<< "$out")/$(ls "$TMP/gcs" | grep -c '^failures__')" "1/0" "a unicode-split credential withholds the whole packet"
# ...while a tput-sgr0-shaped sequence around ordinary text still scans clean.
check "$(printf 'plain \033(B\033[mtext\n' | BUS scan)" "release-bus: scan ok" "a real tput sgr0 sequence around clean text is not a false positive"

# ── an unavailable bus never fails its caller ───────────────────────────────
fresh
out="$(FAKE_GCLOUD_MODE=unauth BUS status; echo "rc=$?")"
has "$out" "release-bus: unavailable (ERROR: (gcloud.storage) You do not currently" "no login: unavailable, with the reason"
has "$out" "rc=0" "  ...exit 0"
t0=$(date +%s)
out="$(FAKE_GCLOUD_MODE=hang OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 BUS claim --id g3 --kind deploy; echo "rc=$?")"
el=$(( $(date +%s) - t0 ))
has "$out" "release-bus: unavailable (timed out)" "a hung gcloud times out"
check "$([ "$el" -le 5 ] && echo bounded || echo "${el}s")" "bounded" "  ...within the deadline, not the hang"
NOG="$TMP/nogcloud"; mkdir -p "$NOG"; ln -sf "$(command -v node)" "$NOG/node"
out="$(PATH="$NOG" OPENWOP_RELEASE_BUS=on node "$ROOT/scripts/lib/release-bus.mjs" status 2>&1; echo "rc=$?")"
has "$out" "release-bus: unavailable (no gcloud)" "no gcloud on PATH: unavailable"
has "$out" "rc=0" "  ...exit 0"
ln -sf "$(command -v perl)" "$NOG/perl"
out="$(PATH="$NOG" OPENWOP_RELEASE_BUS=on node "$ROOT/scripts/lib/release-bus.mjs" status 2>&1; echo "rc=$?")"
has "$out" "release-bus: unavailable (no gcloud)" "no gcloud on PATH (perl present): unavailable"
has "$out" "rc=0" "  ...exit 0"
rm -f "$NOG/perl"
# A timed-out gcloud takes its whole process tree with it. gcloud storage spawns
# a multiprocessing pool; killing only gcloud orphaned it (53 Python processes,
# ~1.5 GB, oldest 20 days on one Mac, measured 2026-12-02).
fresh; rm -f "$TMP/orphan.pid"
out="$(FAKE_GCLOUD_MODE=orphan FAKE_ORPHAN_PID="$TMP/orphan.pid" OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 BUS claim --id g5 --kind gate; echo "rc=$?")"
has "$out" "release-bus: unavailable (timed out)" "a gcloud with a worker pool times out"
has "$out" "rc=0" "  ...exit 0"
opid="$(cat "$TMP/orphan.pid" 2>/dev/null)"
check "$([ -n "$opid" ] && echo spawned || echo none)" "spawned" "  ...the fake pool child did start"
sleep 0.3
if [ -n "$opid" ] && kill -0 "$opid" 2>/dev/null; then alive=orphaned; kill -9 "$opid" 2>/dev/null; else alive=gone; fi
check "$alive" "gone" "  ...and no pool child survives the timeout"
fresh
out="$(PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_LOG="$TMP/calls" OPENWOP_RELEASE_BUS=off node "$ROOT/scripts/lib/release-bus.mjs" claim --id g4 --kind gate 2>&1)"
check "$(wc -c < "$TMP/calls" | tr -d ' ')" "0" "OPENWOP_RELEASE_BUS=off calls nothing"

# ── leases: stale vs live, other host vs ours ───────────────────────────────
past="$(node -e 'console.log(new Date(Date.now()-60000).toISOString())')"
future="$(node -e 'console.log(new Date(Date.now()+3600000).toISOString())')"
fresh "{\"version\":1,\"active\":[{\"id\":\"old\",\"host\":\"hostb\",\"kind\":\"gate\",\"prs\":[1],\"startedAt\":\"$past\",\"leaseUntil\":\"$past\"},{\"id\":\"live\",\"host\":\"hostb\",\"kind\":\"deploy\",\"commit\":\"feedfacecafe\",\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"},{\"id\":\"mine\",\"host\":\"hosta\",\"kind\":\"gate\",\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
out="$(BUS status)"
has "$out" "STALE gate hostb #1" "an expired lease reads STALE"
has "$out" "LIVE  deploy hostb feedfacec" "a live lease reads LIVE"
out="$(BUS warn-others --kinds gate,deploy)"
has "$out" "WARN release-bus: another machine holds a live lease — LIVE  deploy hostb" "warn-others names another host's live lease"
hasnt "$out" "STALE" "  ...never a stale one"
hasnt "$out" "hosta" "  ...never our own"

# ── D9: per-target deploy queue ─────────────────────────────────────────────
T1=run:p/us-central1/svc-a; T2=run:p/us-central1/svc-b
ACQ() { OPENWOP_DEPLOY_QUEUE_POLL_S=1 BUS acquire "$@"; }
fresh
out="$(HOSTN=hosta ACQ --id d1 --kind deploy --targets "$T1")"
has "$out" "acquired deploy d1 on $T1" "an acquire on a free target goes at once"
t0=$(date +%s)
out="$(HOSTN=hostb ACQ --id d2 --kind deploy --targets "$T2" --max-wait-min 1)"
el=$(( $(date +%s) - t0 ))
has "$out" "acquired deploy d2 on $T2" "a deploy to a DIFFERENT target proceeds while the first holds its own"
check "$([ "$el" -le 5 ] && echo at-once || echo "${el}s")" "at-once" "  ...without waiting"
check "$(Q 'q.active.filter(e=>e.state==="running").map(e=>e.id).sort().join()')" "d1,d2" "  ...both are running"

# same target: the second queues, then proceeds once the first releases
( HOSTN=hostb ACQ --id d3 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/d3.out" 2>&1 ) & D3=$!
sleep 3
check "$(Q 'q.active.filter(e=>e.id==="d3").map(e=>e.state).join()')" "waiting" "a deploy to the SAME target queues (waiting entry)"
has "$(cat "$TMP/d3.out")" "queued behind LIVE  deploy hosta \[$T1\]" "  ...and says whom it waits for, on which target"
BUS release --id d1 >/dev/null
wait "$D3"
has "$(cat "$TMP/d3.out")" "acquired deploy d3 on $T1 after" "  ...and proceeds once the first releases"
check "$(Q 'q.active.filter(e=>e.id==="d3").map(e=>e.state).join()')" "running" "  ...as a running lease"

# two simultaneous acquirers: exactly one goes first
fresh
( HOSTN=hosta ACQ --id s1 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/s1.out" 2>&1 ) & S1=$!
( HOSTN=hostb ACQ --id s2 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/s2.out" 2>&1 ) & S2=$!
sleep 3
check "$(Q 'q.active.filter(e=>e.state==="running").length')/$(Q 'q.active.filter(e=>e.state==="waiting").length')" "1/1" "two simultaneous acquirers on one target: exactly one runs, one waits"
first="$(Q 'q.active.find(e=>e.state==="running").id')"
BUS release --id "$first" >/dev/null
wait "$S1"; wait "$S2"
check "$(grep -l 'acquired deploy' "$TMP/s1.out" "$TMP/s2.out" | wc -l | tr -d ' ')" "2" "  ...and the other goes once the first releases"

# FIFO: a later arrival does not jump an earlier waiter
fresh
HOSTN=hosta ACQ --id f0 --kind deploy --targets "$T1" >/dev/null
( HOSTN=hostb ACQ --id f1 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/f1.out" 2>&1 ) & F1=$!
sleep 2
( HOSTN=hostc ACQ --id f2 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/f2.out" 2>&1 ) & F2=$!
sleep 2
BUS release --id f0 >/dev/null
sleep 3
check "$(Q 'q.active.filter(e=>e.state==="running").map(e=>e.id).join()')" "f1" "FIFO: the earlier waiter goes first, the later one still waits"
BUS release --id f1 >/dev/null; wait "$F1"; wait "$F2"
has "$(cat "$TMP/f2.out")" "acquired deploy f2" "  ...and the later one goes after it"

# a stale lease never blocks
fresh "{\"version\":1,\"active\":[{\"id\":\"dead\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"$T1\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$past\"}]}"
t0=$(date +%s); out="$(ACQ --id s3 --kind deploy --targets "$T1" --max-wait-min 1)"; el=$(( $(date +%s) - t0 ))
has "$out" "acquired deploy s3" "a STALE lease on the target never blocks"
check "$([ "$el" -le 5 ] && echo at-once || echo "${el}s")" "at-once" "  ...no wait"

# the max wait proceeds, loudly
fresh "{\"version\":1,\"active\":[{\"id\":\"hog\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"$T1\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
out="$(ACQ --id m1 --kind deploy --targets "$T1" --max-wait-min 0.05; echo "rc=$?")"
has "$out" "WARN release-bus: waited 0 min (max 0.05) for LIVE  deploy hostb" "the max wait PROCEEDS with a WARN naming the holder"
has "$out" "rc=0" "  ...exit 0"
check "$(Q 'q.active.filter(e=>e.id==="m1").map(e=>e.state).join()')" "running" "  ...and the lease it then holds is visible"

# the parent exemption is an exact id (the hog alone on the target each time)
HOG="{\"version\":1,\"active\":[{\"id\":\"hog\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"$T1\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
fresh "$HOG"
out="$(OPENWOP_RELEASE_BUS_PARENT=hog ACQ --id c1 --kind certify --targets "$T1" --max-wait-min 0.05)"
hasnt "$out" "queued behind LIVE  deploy hostb" "a certify run by its parent deploy does not queue behind it"
fresh "$HOG"
out="$(OPENWOP_RELEASE_BUS_PARENT=ho ACQ --id c2 --kind certify --targets "$T1" --max-wait-min 0.03)"
has "$out" "queued behind LIVE  deploy hostb" "  ...the exemption is the exact id, never a prefix"

# OPENWOP_DEPLOY_QUEUE=off skips the wait
out="$(OPENWOP_DEPLOY_QUEUE=off ACQ --id o1 --kind deploy --targets "$T1")"
has "$out" "claimed deploy o1 on $T1" "OPENWOP_DEPLOY_QUEUE=off claims without waiting"

# a pre-targets deploy lease (an older checkout) is the app's own backend
LEG=run:openwop-dev/us-central1/openwop-app-backend
fresh "{\"version\":1,\"active\":[{\"id\":\"old\",\"host\":\"hostb\",\"kind\":\"deploy\",\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
out="$(ACQ --id l1 --kind deploy --targets "$LEG" --max-wait-min 0.03)"
has "$out" "queued behind LIVE  deploy hostb since" "an older checkout's deploy lease (no targets) blocks the app's own backend"
out="$(ACQ --id l2 --kind deploy --targets "$T2" --max-wait-min 1)"
hasnt "$out" "queued behind" "  ...and nothing else"

# an unavailable bus proceeds; a 412 storm keeps queueing
out="$(FAKE_GCLOUD_MODE=unauth ACQ --id u1 --kind deploy --targets "$T1"; echo "rc=$?")"
has "$out" "unavailable (ERROR: (gcloud.storage) You do not currently .*proceeding without the queue" "an unavailable bus: acquire proceeds"
has "$out" "rc=0" "  ...exit 0"
# UNATTENDED fails closed (2026-12-21/22: five same-target overlaps between the
# Air's hand deploys and Pro-48's drain, each behind a fail-open acquire).
fresh "$HOG"
out="$(FAKE_GCLOUD_MODE=unauth OPENWOP_DEPLOY_UNATTENDED=1 ACQ --id un1 --kind deploy --targets "$T1"; echo "rc=$?")"
has "$out" "REFUSED (unattended deploy): the bus is unavailable" "unattended, an unavailable bus REFUSES instead of proceeding"
has "$out" "rc=75" "  ...exit 75 (deploy-queued's 'gave up waiting')"
hasnt "$out" "proceeding without the queue" "  ...and never says it is proceeding"
fresh "$HOG"
out="$(OPENWOP_DEPLOY_UNATTENDED=1 ACQ --id un2 --kind deploy --targets "$T1" --max-wait-min 0.05; echo "rc=$?")"
has "$out" "REFUSED (unattended deploy): waited 0 min (max 0.05) for LIVE  deploy hostb" "unattended, the bounded wait GIVES UP instead of proceeding beside the holder"
has "$out" "rc=75" "  ...exit 75"
check "$(Q 'q.active.map(e=>e.id+":"+(e.state||"running")).join()')" "hog:running" "  ...and leaves no running (or waiting) entry of its own"
fresh "$HOG"
out="$(OPENWOP_DEPLOY_UNATTENDED=1 ACQ --id un3 --kind deploy --targets "$T2" --max-wait-min 0.05; echo "rc=$?")"
has "$out" "acquired deploy un3 on $T2" "unattended, a DIFFERENT target still goes at once"
has "$out" "rc=0" "  ...exit 0"
# a hand deploy that fails open says so when the bus stays down
fresh
out="$(FAKE_GCLOUD_MODE=unauth ACQ --id h1 --kind deploy --targets "$T1"; echo "rc=$?")"
has "$out" "this deploy holds no lease" "attended, a still-unavailable bus says the deploy holds no lease"
# A SLOW bus is retried, so a hand deploy still queues behind a live lease (12-26..28:
# five same-target overlaps, each ending in "verify failed").
fresh "$HOG"; rm -f "$TMP/gcs/.hangcount"
out="$(FAKE_GCLOUD_HANG_N=2 OPENWOP_RELEASE_BUS_TIMEOUT_MS=4000 ACQ --id sl1 --kind deploy --targets "$T1" --max-wait-min 0.5; echo "rc=$?")"
has "$out" "no answer (timed out); retrying" "attended, a bus that times out is retried"
has "$out" "queued behind LIVE  deploy hostb" "  ...and the deploy then queues behind the live lease"
hasnt "$out" "proceeding without the queue" "  ...it never skips the queue"
fresh "$HOG"
out="$(FAKE_GCLOUD_MODE=hang OPENWOP_RELEASE_BUS_TIMEOUT_MS=500 OPENWOP_DEPLOY_QUEUE_RETRY_S=2 ACQ --id sl2 --kind deploy --targets "$T1"; echo "rc=$?")"
has "$out" "unavailable (timed out); proceeding without the queue" "  ...but the retry is bounded: a bus that never answers still lets a hand deploy go (user rule)"
has "$out" "rc=0" "  ...exit 0"
# a hand deploy whose acquire fails but whose second claim lands is recorded as running
fresh
out="$(FAKE_GCLOUD_FAIL_N=1 ACQ --id h2 --kind deploy --targets "$T1"; echo "rc=$?")"
has "$out" "proceeding without the queue" "attended, a failed acquire still proceeds (user rule)"
has "$out" "claimed deploy h2 on $T1" "  ...and its second claim, on a fresh deadline, lands"
check "$(Q 'q.active.filter(e=>e.id==="h2").map(e=>e.state).join()')" "running" "  ...so the other machine sees it running"
# unattended, a bus that drops MID-WAIT refuses (12-21 22:55Z: a poll timed out and the deploy went)
fresh "$HOG"; rm -f "$TMP/down"
( FAKE_GCLOUD_DOWN="$TMP/down" OPENWOP_DEPLOY_QUEUE_RETRY_S=2 OPENWOP_DEPLOY_UNATTENDED=1 ACQ --id un4 --kind deploy --targets "$T1" --max-wait-min 1 > "$TMP/un4.out" 2>&1; echo "rc=$?" >> "$TMP/un4.out" ) & UN4=$!
sleep 3
has "$(cat "$TMP/un4.out")" "queued behind LIVE  deploy hostb" "unattended, it first queues behind the live lease"
touch "$TMP/down"; wait "$UN4"; rm -f "$TMP/down"
has "$(cat "$TMP/un4.out")" "REFUSED (unattended deploy): the bus is unavailable" "  ...and when the bus drops mid-wait it REFUSES"
has "$(cat "$TMP/un4.out")" "rc=75" "  ...exit 75"
hasnt "$(cat "$TMP/un4.out")" "proceeding without the queue" "  ...never proceeds"
# OPENWOP_DEPLOY_QUEUE=off names the live lease it claims over, and still records itself
fresh "$HOG"
out="$(OPENWOP_DEPLOY_QUEUE=off ACQ --id o2 --kind deploy --targets "$T1")"
has "$out" "WARN release-bus: OPENWOP_DEPLOY_QUEUE=off: claiming over LIVE  deploy hostb" "QUEUE=off names the live same-target lease it claims over"
check "$(Q 'q.active.filter(e=>e.id==="o2").map(e=>e.state).join()')" "running" "  ...and records itself as running"
# the shell hook: 75 reaches an unattended caller, never an attended one
cat > "$TMP/acq-caller.sh" <<ACQEOF
#!/usr/bin/env bash
set -uo pipefail
. "$ROOT/scripts/lib/release-bus.sh"
endfn() { :; }
release_bus_acquire_hold acq-1 deploy endfn --targets "$T1" --max-wait-min 0.05 || exit \$?
echo would-deploy
ACQEOF
fresh
out="$(PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_MODE=unauth OPENWOP_RELEASE_BUS=on OPENWOP_DEPLOY_UNATTENDED=1 OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 bash "$TMP/acq-caller.sh" 2>&1; echo "rc=$?")"
has "$out" "rc=75" "release_bus_acquire_hold returns 75 to an unattended caller on an unavailable bus"
hasnt "$out" "would-deploy" "  ...which does not deploy"
out="$(PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_MODE=unauth OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 bash "$TMP/acq-caller.sh" 2>&1; echo "rc=$?")"
has "$out" "would-deploy" "  ...while a hand deploy on the same unavailable bus proceeds (user rule)"

fresh
out="$(FAKE_GCLOUD_412=999 OPENWOP_RELEASE_BUS_TIMEOUT_MS=1200 ACQ --id b1 --kind deploy --targets "$T1" --max-wait-min 0.06; echo "rc=$?")"
has "$out" "queue.json is busy (412); still queued" "a 412 storm is busy, not down: it keeps queueing"
has "$out" "rc=0" "  ...and still ends (max wait), exit 0"

# production per target; the legacy key only for the app's own backend
fresh
BUS set-production --commit aaaa111122223333 --revision r-a --target "$T1" >/dev/null
BUS set-production --commit bbbb111122223333 --revision r-b --target "$LEG" >/dev/null
check "$(Q 'q.productions["'"$T1"'"].commit+" "+q.productions["'"$LEG"'"].revision+" "+q.production.commit')" "aaaa111122223333 r-b bbbb111122223333" "production is per target; the legacy key tracks only the app's own backend"
out="$(BUS status)"
has "$out" "target $T1: production aaaa11112 r-a; idle" "status prints each target's production"

# warn-others --targets: WARN only for a shared target
fresh "{\"version\":1,\"active\":[{\"id\":\"x\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"$T2\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"},{\"id\":\"y\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"$T1\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
out="$(BUS warn-others --kinds deploy --targets "$T1")"
has "$out" "WARN release-bus: another machine holds a live lease — LIVE  deploy hostb \[$T1\]" "warn-others --targets WARNs for a lease on our target"
has "$out" "INFO release-bus: another machine is releasing to a different target — LIVE  deploy hostb \[$T2\]" "  ...and is only INFO for another server"

# targets are derived from deploy.env, never typed
tg="$( . "$ROOT/scripts/lib/release-bus.sh"; OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=eu OPENWOP_DEPLOY_SERVICE=s OPENWOP_DEPLOY_FIREBASE_PROJECT=fp OPENWOP_DEPLOY_HOSTING_TARGET=app release_bus_targets backend frontend)"
check "$tg" "run:p/eu/s,hosting:fp/app" "release_bus_targets derives run: and hosting: ids from deploy.env"
tg="$( . "$ROOT/scripts/lib/release-bus.sh"; OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_SERVICE=s OPENWOP_DEPLOY_FIREBASE_PROJECT=fp OPENWOP_DEPLOY_HOSTING_TARGET=app release_bus_targets backend)"
check "$tg" "run:p/us-central1/s" "  ...a backend-only deploy claims only run:"

# ── the shell hook: chains the caller's EXIT trap, never changes its status ──
cat > "$TMP/caller.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
trap 'echo previous-trap-ran >> "$TMP/marker"' EXIT
. "$ROOT/scripts/lib/release-bus.sh"
endfn() { printf '{"kind":"deploy","phase":"end","exit":%s}' "\$1"; }
release_bus_hold hook-1 deploy endfn --commit abc
release_bus publish '{"kind":"deploy","phase":"start"}'
exit "\${CALLER_RC:-0}"
EOF
for mode in ok unauth hang off; do
  for want in 0 7; do
    fresh; rm -f "$TMP/marker"
    case "$mode" in off) BUSV=off; FM="";; ok) BUSV=on; FM="";; *) BUSV=on; FM="$mode";; esac
    ( PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_MODE="$FM" OPENWOP_RELEASE_BUS="$BUSV" OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 CALLER_RC="$want" bash "$TMP/caller.sh" >/dev/null 2>&1 ); rc=$?
    check "$rc/$(cat "$TMP/marker" 2>/dev/null)" "$want/previous-trap-ran" "hook, bus $mode, caller exit $want: same exit, previous EXIT trap still runs"
  done
done
fresh
( PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" OPENWOP_RELEASE_BUS=on CALLER_RC=3 bash "$TMP/caller.sh" >/dev/null 2>&1 )
check "$(Q 'q.active.length')" "0" "the EXIT hook released the lease"
check "$(ls "$TMP/gcs" | grep '^events__' | grep -vc '\.gen$')" "2" "  ...and published start and end"
check "$(cat "$TMP"/gcs/events__* | grep -c '"phase":"end","exit":3')" "1" "  ...the end event carries the caller's exit status"

# publish-evidence's certify acquire never refuses: its real line, run unattended on a down bus
pe_line="$(grep -m1 'release_bus_acquire_hold "certify-' "$ROOT/scripts/publish-evidence.sh")"
[ -n "$pe_line" ] || bad "publish-evidence.sh has no certify acquire line"
cat > "$TMP/pe-caller.sh" <<PEEOF
#!/usr/bin/env bash
set -uo pipefail
. "$ROOT/scripts/lib/release-bus.sh"
cut_bus_end() { :; }; CUT_TARGET="$T1"
$pe_line || exit \$?
echo would-cut
PEEOF
fresh
out="$(PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_MODE=unauth OPENWOP_RELEASE_BUS=on OPENWOP_DEPLOY_UNATTENDED=1 OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 bash "$TMP/pe-caller.sh" 2>&1; echo "rc=$?")"
has "$out" "would-cut" "publish-evidence's acquire stays fail-open even under an unattended deploy (its parent already holds the target)"
has "$out" "rc=0" "  ...exit 0"

# deploy.sh's own refusal branch, run for real in a fixture root: unattended, a live
# lease on its target, the wait at its bound -> exit 75 before preflight, and the
# bus gets a REFUSED event, never "FAILED rc=75" for a deploy that never started.
DR="$TMP/droot"; rm -rf "$DR"; mkdir -p "$DR/scripts/lib"
cp "$ROOT/scripts/deploy.sh" "$DR/scripts/"
cp "$ROOT/scripts/lib/release-bus.sh" "$ROOT/scripts/lib/release-bus.mjs" "$ROOT/scripts/lib/gcloud-storage.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$ROOT/scripts/lib/firebase-identity.sh" "$DR/scripts/lib/"
printf '#!/usr/bin/env bash\necho PREFLIGHT-RAN; echo "window-age=$(( $(date -u +%%s) - DEPLOY_START_EPOCH ))"; exit 1\n' > "$DR/scripts/preflight-deploy.sh"
cat > "$DR/scripts/deploy.env" <<DENV
OPENWOP_DEPLOY_SERVICE=svc-a
OPENWOP_DEPLOY_PROJECT=p
OPENWOP_DEPLOY_REGION=us-central1
OPENWOP_DEPLOY_ACCOUNT=a@example.test
OPENWOP_DEPLOY_HOSTING_TARGET=h
OPENWOP_DEPLOY_FIREBASE_PROJECT=f
OPENWOP_DISTRIBUTION=default
BASE=http://127.0.0.1:9
DENV
( cd "$DR" && git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m fixture )
DEP() { ( cd "$DR" && PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_HOST=hosta OPENWOP_DEPLOY_LOCAL_LOCK=off \
  OPENWOP_DEPLOY_QUEUE_POLL_S=1 OPENWOP_DEPLOY_QUEUE_MAX_MIN=0.05 OPENWOP_RELEASE_BUS_RENEW_S=0 "$@" bash scripts/deploy.sh --frontend-only 2>&1; echo "rc=$?" ); }
# --frontend-only: the fixture has no write-build-commit.mjs; the target is then hosting:f/h.
FHOG="{\"version\":1,\"active\":[{\"id\":\"hog\",\"host\":\"hostb\",\"kind\":\"deploy\",\"state\":\"running\",\"targets\":[\"hosting:f/h\"],\"startedAt\":\"$past\",\"leaseUntil\":\"$future\"}]}"
fresh "$FHOG"
out="$(DEP env OPENWOP_DEPLOY_UNATTENDED=1)"
has "$out" "deploy: refused — unattended" "deploy.sh, unattended, refuses when the same-target wait hits its bound"
has "$out" "rc=75" "  ...exit 75 (deploy-queued: gave up waiting)"
hasnt "$out" "PREFLIGHT-RAN" "  ...before preflight, so nothing is built or shipped"
ev="$(cat "$TMP"/gcs/events__* 2>/dev/null)"
check "$(grep -c '"phase":"refused"' <<< "$ev")/$(grep -c 'FAILED rc=75' <<< "$ev")/$(grep -c '"phase":"start"' <<< "$ev")" "1/0/0" "  ...and publishes ONE refused event: no start, no 'FAILED rc=75'"
check "$(Q 'q.active.map(e=>e.id).join()')" "hog" "  ...and leaves no lease of its own"
fresh "$FHOG"
out="$(DEP env -u OPENWOP_DEPLOY_UNATTENDED)"
has "$out" "PREFLIGHT-RAN" "deploy.sh by hand on the same queue still goes ahead after the bound (user rule)"
hasnt "$out" "deploy: refused" "  ...with no refusal"
# The peer-build window starts at a CLEAN turn: queue time counted in made verify see
# the build it had waited behind, and roll back (12-26 06:44Z's shape). A deploy that
# goes ahead beside a live lease keeps the whole window, so verify sees the overlap.
age_of() { sed -n 's/^window-age=//p' <<< "$1"; }
fresh "$FHOG"
( sleep 9; BUS release --id hog >/dev/null ) & HOGREL=$!
out="$(DEP env -u OPENWOP_DEPLOY_UNATTENDED OPENWOP_DEPLOY_QUEUE_MAX_MIN=2)"; wait "$HOGREL"
age="$(age_of "$out")"
hasnt "$out" "PROCEEDING anyway" "deploy.sh waits for the holder and gets a clean turn"
check "$([ -n "$age" ] && [ "$age" -lt 8 ] && echo after-the-wait || echo "age ${age:-none}")" "after-the-wait" "  ...and its peer-build window leaves out the time it queued"
fresh "$FHOG"
out="$(DEP env -u OPENWOP_DEPLOY_UNATTENDED OPENWOP_DEPLOY_QUEUE_MAX_MIN=0.1)"
age="$(age_of "$out")"
has "$out" "PROCEEDING anyway" "deploy.sh past its bound goes ahead beside the live lease"
check "$([ -n "$age" ] && [ "$age" -ge 6 ] && echo whole-wait || echo "age ${age:-none}")" "whole-wait" "  ...and its peer-build window still covers the wait"
fresh "$FHOG"; rm -f "$TMP/down"
( sleep 4; touch "$TMP/down" ) & DOWNER=$!
out="$(DEP env -u OPENWOP_DEPLOY_UNATTENDED OPENWOP_DEPLOY_QUEUE_MAX_MIN=2 OPENWOP_DEPLOY_QUEUE_RETRY_S=3 FAKE_GCLOUD_DOWN="$TMP/down")"; wait "$DOWNER"; rm -f "$TMP/down"
age="$(age_of "$out")"
has "$out" "proceeding without the queue" "deploy.sh that loses the bus mid-wait goes ahead"
check "$([ -n "$age" ] && [ "$age" -ge 6 ] && echo whole-wait || echo "age ${age:-none}")" "whole-wait" "  ...and its peer-build window still covers the wait"

# release retries once: a timed-out release left a LIVE phantom lease (12-21 13:07Z, 22:20Z)
fresh
BUS claim --id rr1 --kind deploy --targets "$T1" >/dev/null
: > "$TMP/calls"
out="$(FAKE_GCLOUD_MODE=unauth BUS release --id rr1)"
has "$out" "unavailable" "a release that never lands still says so"
check "$(grep -c 'objects describe' "$TMP/calls" | tr -d ' ')" "2" "  ...after ONE retry on a fresh deadline (not zero, not a loop)"

# ── renew + the heartbeat (train 201 read STALE mid-gate, 2026-11-03) ───────
fresh
BUS claim --id r1 --kind gate --ttl-min 1 >/dev/null
before="$(Q 'q.active[0].leaseUntil')"
out="$(BUS renew --id r1 --ttl-min 30)"
has "$out" "release-bus: renewed gate r1" "renew reports the new lease"
check "$(Q 'Date.parse(q.active[0].leaseUntil) - Date.now() > 25*60000')" "true" "  ...and pushes leaseUntil to now + the TTL"
BUS renew --id r1 --ttl-min 0.01 >/dev/null
check "$(Q 'Date.parse(q.active[0].leaseUntil) - Date.now() > 25*60000')" "true" "  ...never shortens it"
check "$(Q 'q.active[0].leaseUntil > "'"$before"'"')" "true" "  ...(the 30-min renewal outlasted the 1-min claim)"
out="$(BUS renew --id gone)"
has "$out" "no running lease gone" "renew of a released id says so"
check "$(Q 'q.active.length')" "1" "  ...and never creates an entry (a heartbeat racing release cannot revive one)"

cat > "$TMP/beat.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
. "$ROOT/scripts/lib/release-bus.sh"
release_bus_hold beat-1 gate '' --ttl-min 0.05
sleep 6
node -e 'const q=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=q.active.find(x=>x.id==="beat-1");console.log(e&&Date.parse(e.leaseUntil)>Date.now()?"LIVE":"STALE")' "$TMP/gcs/queue.json" > "$TMP/beat.marker"
EOF
for every in 1 0; do
  fresh; rm -f "$TMP/beat.marker"
  ( PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_RENEW_S="$every" bash "$TMP/beat.sh" >/dev/null 2>&1 )
  if [ "$every" = 1 ]; then
    check "$(cat "$TMP/beat.marker")" "LIVE" "a hold that outlives its 3 s lease still reads LIVE (heartbeat every 1 s)"
    sleep 2
    check "$(Q 'q.active.length')" "0" "  ...the EXIT hook released it and no heartbeat revived it"
  else
    check "$(cat "$TMP/beat.marker")" "STALE" "  ...control: with the heartbeat off the same hold reads STALE"
  fi
done

# ── merge-train.sh: same exit status whatever the bus does ──────────────────
G() { git -c user.email=t@t -c user.name=t "$@"; }
setup_train() {
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/tbin" "$TMP/fake"
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  ( cd "$TMP/repo"
    mkdir -p scripts/lib backend/typescript frontend/react
    cp "$ROOT/scripts/merge-train.sh" scripts/
    cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/release-bus.sh" "$ROOT/scripts/lib/release-bus.mjs" "$ROOT/scripts/lib/gcloud-storage.mjs" "$ROOT/scripts/lib/entry-module.mjs" scripts/lib/
    printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
    echo '{}' > backend/typescript/package-lock.json; echo '{}' > frontend/react/package-lock.json
    printf '{"version":1,"preset":"openwop"}\n' > hyvemind.json
    printf 'node_modules/\n' > .gitignore; echo base > base.txt
    G add -A && G commit -qm base && G push -q origin main
    for n in 1 2; do
      G checkout -q -b "pr$n" main; echo "$n" > "f$n.txt"; [ "$n" = 2 ] && echo boom > BREAK
      G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
    done
    G checkout -q main ) >/dev/null 2>&1
  mkdir -p "$TMP/tbin" "$TMP/fake"
  cat > "$TMP/tbin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
n="$3"
case "$1 $2" in
  "pr view")
    if [ -f "$FAKE_DIR/merged-$n" ]; then st=MERGED; else st=OPEN; fi
    case "$*" in
      *headRefName*) oid=$(git -C "$FAKE_REPO" rev-parse "origin/pr$n"); printf '%s\tmain\tpr%s\t%s\tfalse\n' "$st" "$n" "$oid" ;;
      *headRefOid*) oid=$(git -C "$FAKE_REPO" rev-parse "origin/pr$n"); printf '%s\t%s\n' "$st" "$oid" ;;
      *) echo "$st" ;;
    esac ;;
  "pr merge")
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pr$n" "origin/pr$n"
    git -C "$w" push -q origin main
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
  cat > "$TMP/tbin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci")
    if [ -n "${FAKE_TRAIN_SIGNAL:-}" ]; then
      # Signal only this isolated fixture's train, never another process.
      kill -s "$FAKE_TRAIN_SIGNAL" "$FAKE_TRAIN_PID"
      exit 143
    fi
    [ ! -f BREAK ] ;;
esac
FAKE
  # Exercise the same CI result through the pinned evidence wrapper. Unknown
  # commands fail closed so a new wrapper cannot silently bypass the red fixture.
  cat > "$TMP/tbin/npx" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "-y hyvemind@0.5.0 gate")
    npm run ci || exit $?
    git rev-parse 'HEAD^{tree}' > "$FAKE_DIR/evidence-tree" ;;
  "-y hyvemind@0.5.0 evidence")
    [ "$(cat "$FAKE_DIR/evidence-tree")" = "$(git rev-parse 'HEAD^{tree}')" ] ;;
  "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;;
  *) echo "unexpected npx invocation: $*" >&2; exit 2 ;;
esac
FAKE
  chmod +x "$TMP/tbin/gh" "$TMP/tbin/npm" "$TMP/tbin/npx"
}
# The train runs with INT and TERM at their DEFAULT disposition. ci.sh runs this
# file as a background lane, and a background job of a non-interactive shell
# starts with SIGINT ignored; bash cannot un-ignore a signal ignored on entry, so
# the INT case below then got exit 1 every time inside the gate while passing
# alone (2026-10-29, MyndHyve overlay gate, two reds). perl resets both before exec.
DEFAULT_SIGNALS=""
command -v perl >/dev/null 2>&1 && DEFAULT_SIGNALS="perl -e \$SIG{INT}=\$SIG{TERM}='DEFAULT';exec(@ARGV)||die"
run_train() { # <bus mode> <pr>…
  local m="$1"; shift
  local BUSV=on FM=""; case "$m" in off) BUSV=off ;; unauth|hang) FM="$m" ;; esac
  ( cd "$TMP/repo" && PATH="$TMP/tbin:$BIN:$PATH" FAKE_DIR="$TMP/fake" FAKE_REPO="$TMP/repo" FAKE_ORIGIN="$TMP/origin.git" \
      FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_MODE="$FM" OPENWOP_RELEASE_BUS="$BUSV" OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 OPENWOP_RELEASE_BUS_HOST=hosta \
      OPENWOP_TRAIN_DIR="$TMP/repo-train" $DEFAULT_SIGNALS \
        bash -c 'export FAKE_TRAIN_PID=$$; exec bash scripts/merge-train.sh "$@"' _ "$@" > "$TMP/train.out" 2>&1; echo $? )
}
for m in ok unauth hang off; do
  setup_train; fresh
  check "$(run_train "$m" 1)" "0" "merge-train green with the bus $m: exit 0"
  check "$([ -e "$TMP/repo-train.lock" ] && echo held || echo free)" "free" "  ...the train lock is released"
  if [ "$m" = ok ]; then
    check "$(Q 'q.active.length')" "0" "  ...its active entry is released"
    check "$(cat "$TMP"/gcs/events__* | grep -c '"phase":"result"[^}]*"result":"GREEN"')" "1" "  ...it published a GREEN result"
  fi
  setup_train; fresh
  check "$(run_train "$m" 2)" "1" "merge-train red with the bus $m: exit 1"
  if [ "$m" = ok ]; then
    check "$(cat "$TMP"/gcs/events__* | grep -c '"result":"RED #2"')" "1" "  ...it published RED #2"
  fi
done

# A pending TERM during the gate must not publish GREEN. Without the train's
# explicit signal handler, Bash's EXIT hook can observe zero (incident 2026-10-27).
for signal in TERM INT; do
  case "$signal" in TERM) want=143 ;; INT) want=130 ;; esac
  setup_train; fresh
  check "$(FAKE_TRAIN_SIGNAL="$signal" run_train ok 1)" "$want" "interrupted train $signal exits $want"
  check "$(Q 'q.active.length')" "0" "  ...the interrupted train releases its bus lease"
  check "$([ -e "$TMP/repo-train.lock" ] && echo held || echo free)" "free" "  ...the interrupted train releases its local lock"
  check "$(cat "$TMP"/gcs/events__* | grep -c '"result":"GREEN"')" "0" "  ...the interrupted train never publishes GREEN"
  check "$(cat "$TMP"/gcs/events__* | grep -c "\"result\":\"STOPPED rc=$want\"")" "1" "  ...the bus result preserves the signal exit"
  check "$([ -f "$TMP/fake/merged-1" ] && echo merged || echo open)" "open" "  ...an interrupted gate never merges"
done

echo
echo "release bus: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
