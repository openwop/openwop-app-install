#!/usr/bin/env bash
# ADR 1233 — behaviour test for the gate-machine pool (items 12 and 14).
#
# Offline, on one Mac. A fake `gcloud` (objects + generations in a temp dir,
# conditional writes atomic as in GCS) stands in for the bus bucket; two clones
# of a throwaway origin stand in for two Macs, each running the REAL
# merge-train.sh with the pool's hook, a fake `gh` that merges for real into the
# origin, and a fake `npm run ci` that is red exactly when the tree has BREAK.
#
# Proves:
#   - OFF by default: no command touches the bucket, the hook is a no-op;
#   - exactly one claim per epoch (8 concurrent claimers, one wins);
#   - a lost lease is re-queued at epoch + 1; the old holder can neither renew nor land;
#   - exactly one lander per job (create-only land token, idempotent for its holder);
#   - merge-train's land guard refuses a pool train without the live lease (fails closed);
#   - merge-train's result phrases the pool parses still exist (drift tripwire);
#   - two machines drain a queue: each job lands once, main's tree is each gated tree;
#   - parallel bisect: a red pair is split into halves gated on both machines;
#     both halves red STOPS (no further split), decided exactly once;
#   - speculation: train k+1 gated on top of k lands without a re-gate; when k is
#     red, k+1 is re-queued and gated on its own;
#   - a holder that loses its lease mid-gate kills its train; nothing lands.
#
# --sabotage: re-runs the checks against copies with one guard removed each, and
# passes only if every copy goes red (the witness that each check can fail).
set -uo pipefail
export OPENWOP_RELEASE_BUS=off   # ADR 0991 D7: never the real bus
unset OPENWOP_TRAIN_RETRY_RED TRACEGATE_TRAIN_ID TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN OPENWOP_TRAIN_VERDICT_CMD \
      OPENWOP_GATE_POOL OPENWOP_GATE_POOL_SPECULATE OPENWOP_GATE_POOL_PARALLEL_BISECT OPENWOP_GATE_POOL_JOB OPENWOP_GATE_POOL_EPOCH \
      OPENWOP_VITEST_SHARDS OPENWOP_REMOTE_GATE
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${GATE_POOL_SRC:-$ROOT}"   # where gate-pool.mjs / the hook come from (the sabotage run swaps it)

if [ "${1:-}" = --sabotage ]; then
  S="$(mktemp -d "${TMPDIR:-/tmp}/gate-pool-sab.XXXXXX")"; trap 'rm -rf "$S"' EXIT
  red=0; total=0
  sabotage() { # sabotage <name> <file> <perl substitution>
    total=$((total + 1))
    rm -rf "$S/src"; mkdir -p "$S/src/scripts/lib"
    cp "$ROOT/scripts/lib/gate-pool.mjs" "$ROOT/scripts/lib/gate-pool-hook.sh" "$ROOT/scripts/lib/gcloud-storage.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$S/src/scripts/lib/"
    cp "$ROOT/scripts/merge-train.sh" "$S/src/scripts/"
    perl -0pi -e "$3" "$S/src/scripts/$2"
    if cmp -s "$S/src/scripts/$2" "$ROOT/scripts/$2"; then echo "  sabotage '$1' did not apply"; return; fi
    if GATE_POOL_SRC="$S/src" GATE_POOL_QUICK="${GATE_POOL_QUICK:-0}" bash "$ROOT/scripts/test-gate-pool.sh" > "$S/out" 2>&1; then
      echo "  ✗ sabotage '$1': the test stayed GREEN"
    else
      red=$((red + 1)); echo "  ✓ sabotage '$1': red ($(grep -c '✗' "$S/out") check(s))"
    fi
  }
  echo "▶ gate-pool sabotage witnesses"
  sabotage "claim ignores a live lease" lib/gate-pool.mjs 's/if \(cur && isLive\(cur\.body\)\) return null;//'
  sabotage "claim writes without a generation precondition" lib/gate-pool.mjs "s/writeObj\(\`leases\/\\\$\{id\}\.json\`, lease, cur \? cur\.gen : '0'\)/writeObj(\`leases\/\\\${id}.json\`, lease)/"
  sabotage "land token is not create-only" lib/gate-pool.mjs 's/if \(createOnly\(`land\/\$\{id\}\.json`, tok\)\) return \{ ok: true \};/writeObj(`land\/\${id}.json`, tok); return { ok: true };/'
  sabotage "land token skips the lease check" lib/gate-pool.mjs 's/if \(!cur \|\| cur\.body\.epoch !== epoch \|\| cur\.body\.host !== HOST \|\| !isLive\(cur\.body\)\) \{/if (false) {/'
  sabotage "renew never notices a lost lease" lib/gate-pool.mjs 's/if \(!cur \|\| cur\.body\.epoch !== epoch \|\| cur\.body\.host !== HOST \|\| cur\.body\.released\) return false;/if (!cur) return false;/'
  sabotage "both-red halves are split anyway" lib/gate-pool.mjs "s/if \(kids\.every\(\(k\) => s\.done\.get\(k\.id\)\.body\.result === 'RED'\)\) action = 'stop-both-red';\n  else \{/{/"
  sabotage "the speculative lander skips the prefix-tree check" lib/gate-pool.mjs 's/  if \(before !== spec\.prefixTree\) return \{ result: .REQUEUE.[^\n]*\n//'
  sabotage "a failed fetch reads as main's tree" lib/gate-pool.mjs 's/if \(git\(.fetch., .-q., .origin.\)\.status !== 0\) return null; //'
  sabotage "merge-train skips the land guard" merge-train.sh 's/gate_pool_land_guard "\$TRAIN_TREE" \|\| exit 1; fi/true; fi/'
  sabotage "the hook trusts a bare exit 0" lib/gate-pool-hook.sh 's/\[ "\$rc" -eq 0 \] && grep -q [^\n]*&& return 0/[ "\$rc" -eq 0 ] \&\& return 0/'
  echo "gate-pool sabotage: $red of $total red"
  [ "$red" -eq "$total" ]; exit
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/gate-pool.XXXXXX")"
cleanup() { jobs -p | xargs kill 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
has() { if grep -q -- "$2" <<< "$1"; then ok "$3"; else bad "$3 (no '$2' in: $(tail -4 <<< "$1" | tr '\n' ' '))"; [ -z "${GATE_POOL_DEBUG:-}" ] || printf '%s\n' "$1" >&2; fi; }
hasnt() { if grep -q -- "$2" <<< "$1"; then bad "$3 (found '$2')"; else ok "$3"; fi; }
G() { git -c user.email=t@t -c user.name=t "$@"; }

# ── fakes ────────────────────────────────────────────────────────────────────
BIN="$TMP/bin"; mkdir -p "$BIN" "$TMP/gcs"
cat > "$BIN/gcloud" <<'FAKE'
#!/usr/bin/env node
// Fake `gcloud storage` over a directory. A conditional write is atomic, as in GCS.
const fs = require('fs'); const path = require('path');
const dir = process.env.FAKE_GCS; const logf = process.env.FAKE_GCLOUD_LOG;
const args = process.argv.slice(2).filter((a) => a !== '--quiet');
if (logf) fs.appendFileSync(logf, args.join(' ') + '\n');
if (process.env.FAKE_GCLOUD_MODE === 'unauth') { process.stderr.write('ERROR: (gcloud.storage) You do not currently have an active account selected.\n'); process.exit(1); }
if (args[0] !== 'storage') process.exit(2);
const obj = (u) => { const m = /^gs:\/\/[^/]+\/(.+)$/.exec(u); return m ? m[1] : null; };
const file = (o) => path.join(dir, o.replace(/\//g, '__'));
const gen = (o) => (fs.existsSync(file(o) + '.gen') ? fs.readFileSync(file(o) + '.gen', 'utf8').trim() : null);
const sub = args[1];
if (sub === 'objects' && args[2] === 'describe') { const g = gen(obj(args[3])); if (!g) { process.stderr.write('ERROR: 404 not found\n'); process.exit(1); } process.stdout.write(g + '\n'); process.exit(0); }
if (sub === 'cat') { let out = ''; for (const a of args.slice(2)) { const [u, want] = a.split('#'); const o = obj(u); const g = gen(o); if (!g || (want && want !== g)) { process.stderr.write('ERROR: 404\n'); process.exit(1); } out += fs.readFileSync(file(o), 'utf8'); } process.stdout.write(out); process.exit(0); }
if (sub === 'ls') { const p = obj(args[2]).replace(/\*$/, ''); const names = fs.readdirSync(dir).filter((f) => !f.endsWith('.gen') && !f.startsWith('.')).map((f) => f.replace(/__/g, '/')).filter((n) => n.startsWith(p)).sort();
  if (!names.length) { process.stderr.write('ERROR: One or more URLs matched no objects.\n'); process.exit(1); } process.stdout.write(names.map((n) => `gs://bucket/${n}`).join('\n') + '\n'); process.exit(0); }
if (sub === 'cp') {
  const [src, dst] = [args[2], args[3]];
  if (src.startsWith('gs://')) { const o = obj(src); if (!gen(o)) { process.stderr.write('ERROR: 404 No URLs matched\n'); process.exit(1); } fs.copyFileSync(file(o), dst); process.exit(0); }
  const o = obj(dst); const m = args.find((a) => a.startsWith('--if-generation-match=')); const want = m ? m.split('=')[1] : null;
  const lk = path.join(dir, '.lock');
  for (;;) { try { fs.mkdirSync(lk); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); } }
  try {
    const cur = gen(o);
    if (want !== null && (want === '0' ? cur !== null : cur !== want)) { process.stderr.write('ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.\n'); process.exitCode = 1; }
    else { fs.copyFileSync(src, file(o)); fs.writeFileSync(file(o) + '.gen', String(Date.now() * 1000 + Math.floor(Math.random() * 1000))); }
  } finally { fs.rmdirSync(lk); }
  process.exit(process.exitCode ?? 0);
}
process.stderr.write('fake: unhandled ' + args.join(' ') + '\n'); process.exit(2);
FAKE
# fake gh: PR n is branch prN of the origin; a merge merges for real (serialised).
cat > "$BIN/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
[ "$1" = api ] && { echo '[]'; exit 0; }
n="$3"
case "$1 $2" in
  "pr view")
    if [ -f "$FAKE_DIR/merged-$n" ]; then st=MERGED; else st=OPEN; fi
    oid=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    case "$*" in
      *headRefName*) printf '%s\tmain\tpr%s\t%s\tfalse\n' "$st" "$n" "$oid" ;;
      *headRefOid*) printf '%s\t%s\n' "$st" "$oid" ;;
      *) echo "$st" ;;
    esac ;;
  "pr merge")
    expected=""; shift 3
    while [ "$#" -gt 0 ]; do case "$1" in --match-head-commit) expected="$2"; shift 2 ;; *) shift ;; esac; done
    until mkdir "$FAKE_DIR/gh.lock" 2>/dev/null; do sleep 0.05; done
    trap 'rmdir "$FAKE_DIR/gh.lock"' EXIT
    [ ! -f "$FAKE_DIR/merged-$n" ] || { echo "already merged" >&2; exit 1; }
    actual=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    [ -z "$expected" ] || [ "$actual" = "$expected" ] || { echo 'API refused: head changed' >&2; exit 1; }
    w="$FAKE_DIR/mergewt-$$"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pr$n" "origin/pr$n"
    git -C "$w" push -q origin main
    rm -rf "$w"
    echo "$n" >> "$FAKE_DIR/merges"
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
cat > "$BIN/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci")
    echo "$(basename "$(dirname "$PWD")")/$(basename "$PWD") $(git rev-parse --short HEAD): $(ls f*.txt 2>/dev/null | tr '\n' ' ')" >> "$FAKE_DIR/gates"
    sleep "${FAKE_GATE_SLEEP:-0}"
    [ ! -f BREAK ] || exit 1 ;;
esac
FAKE
cat > "$BIN/npx" <<'FAKE'
#!/usr/bin/env bash
case "$*" in "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;; *) echo "unexpected npx $*" >&2; exit 2 ;; esac
FAKE
chmod +x "$BIN"/*

export PATH="$BIN:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_LOG="$TMP/gcalls" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git"
export OPENWOP_GATE_POOL_HEAVY=off OPENWOP_GATE_POOL_SUITE_CHECK=off OPENWOP_GATE_POOL_QUIET=1 OPENWOP_GATE_POOL_POLL_S=1 OPENWOP_GATE_POOL_RENEW_S=1
MJS="$SRC/scripts/lib/gate-pool.mjs"
P() { OPENWOP_GATE_POOL_HOST="${HOSTN:-hosta}" node "$MJS" "$@" 2>&1; }
# Run a JS snippet with the module imported as `m` (as host $HOSTN).
J() { OPENWOP_GATE_POOL_HOST="${HOSTN:-hosta}" node --input-type=module -e "const m = await import('$MJS'); $1" 2>&1; }
freshgcs() { rm -rf "$TMP/gcs"; mkdir -p "$TMP/gcs"; : > "$TMP/gcalls"; }

echo "▶ gate pool: off by default"
freshgcs
out="$(P enqueue --prs 1,2)"; has "$out" 'off' "enqueue says off"
out="$(P worker)"; has "$out" 'off' "worker says off"
check "$(wc -l < "$TMP/gcalls" | tr -d ' ')" 0 "  ...and neither touched the bucket"
out="$(bash -c ". '$SRC/scripts/lib/gate-pool-hook.sh'; gate_pool_land_guard tree; echo rc=\$?")"
has "$out" 'rc=0' "the merge-train hook is a no-op outside a pool job"
check "$(wc -l < "$TMP/gcalls" | tr -d ' ')" 0 "  ...without a bucket call"
mkdir -p "$TMP/silent"; cp "$SRC/scripts/lib/gate-pool-hook.sh" "$TMP/silent/"; echo 'process.exit(0)' > "$TMP/silent/gate-pool.mjs"
out="$(OPENWOP_GATE_POOL_JOB=j OPENWOP_GATE_POOL_EPOCH=1 bash -c ". '$TMP/silent/gate-pool-hook.sh'; gate_pool_land_guard tree; echo rc=\$?" 2>&1)"
has "$out" 'rc=1' "a land-token call that exits 0 WITHOUT granting is a refusal (no silent grant)"
export OPENWOP_GATE_POOL=on

echo "▶ claims: exactly one per epoch"
freshgcs
P enqueue --prs 1,2 --id job-a >/dev/null
for h in h1 h2 h3 h4 h5 h6 h7 h8; do ( HOSTN=$h J "console.log(m.claim('job-a') ? 'WON' : 'lost')" > "$TMP/claim-$h" ) & done; wait
check "$(cat "$TMP"/claim-h* | grep -c WON)" 1 "8 concurrent claimers: exactly one wins"
winner="$(grep -l WON "$TMP"/claim-h* | sed 's/.*claim-//')"
check "$(HOSTN=$winner J "console.log(m.claim('job-a') ? 'again' : 'held')")" held "a live lease cannot be claimed again, even by its holder"

echo "▶ a lost lease is re-queued; its old holder can neither renew nor land"
freshgcs
P enqueue --prs 1 --id job-b >/dev/null
OPENWOP_GATE_POOL_TTL_MIN=0.005 HOSTN=hosta J "console.log(m.claim('job-b').epoch)" >/dev/null
sleep 0.5
check "$(HOSTN=hostb J "console.log(m.claim('job-b')?.epoch)")" 2 "an expired lease is claimable again, at epoch 2"
check "$(HOSTN=hosta J "console.log(m.renew('job-b', 1))")" false "the old holder's renew fails"
out="$(HOSTN=hosta P land-token --job job-b --epoch 1 --tree t1; echo "rc=$?")"
has "$out" 'REFUSING' "the old holder may not land" ; has "$out" 'rc=1' "  ...exit 1"
check "$(HOSTN=hostb J "console.log(m.renew('job-b', 2))")" true "the new holder renews"

echo "▶ exactly one lander"
out="$(HOSTN=hostb P land-token --job job-b --epoch 2 --tree t2; echo "rc=$?")"; has "$out" 'rc=0' "the live holder takes the land token"
out="$(HOSTN=hostb P land-token --job job-b --epoch 2 --tree t3; echo "rc=$?")"; has "$out" 'again' "  ...and may take it again (merge-train's rebuild after a moved main)"
OPENWOP_GATE_POOL_TTL_MIN=0.005 HOSTN=hostb J "m.releaseLease('job-b', 2)" >/dev/null
check "$(HOSTN=hostc J "console.log(m.claim('job-b')?.epoch)")" 3 "a released lease is claimable (epoch 3)"
out="$(HOSTN=hostc P land-token --job job-b --epoch 3 --tree t4; echo "rc=$?")"
has "$out" 'already being landed by hostb' "a later holder cannot land a job another machine is landing"; has "$out" 'rc=1' "  ...exit 1"
out="$(FAKE_GCLOUD_MODE=unauth HOSTN=hostc P land-token --job job-b --epoch 3 --tree t4; echo "rc=$?")"
has "$out" 'rc=1' "an unreachable bucket refuses to land (fails closed)"

echo "▶ merge-train phrases the pool parses (drift tripwire)"
for p in 'merge-train: the train is RED for #' 'merge-train: STOPPED on ' 'merge-train: NOT A PR, left open:' 'the train is RED on the remote gate for #' 'gate_pool_land_guard "$TRAIN_TREE" || exit 1'; do
  if grep -qF -- "$p" "$SRC/scripts/merge-train.sh"; then ok "merge-train.sh still says: $p"; else bad "merge-train.sh no longer says: $p"; fi
done
check "$(J "console.log(m.classify(1, 'merge-train: STOPPED on do-not-bisect:load (red sub-gate #1 #2)'))")" STOPPED "a do-not-bisect stop is STOPPED, not RED"
check "$(J "console.log(m.classify(1, 'merge-train: the train is RED for #1 #2. Nothing of it was merged.'))")" RED "a red train is RED"
check "$(J "console.log(m.classify(3, 'merge-train: another train holds the lock'))")" BUSY "exit 3 (the machine's train lock) gives the job back"

echo "▶ choose: speculation only when switched on"
freshgcs
P enqueue --prs 1 --id k1 >/dev/null; P enqueue --prs 2 --id k2 >/dev/null
HOSTN=hosta J "m.claim('k1')" >/dev/null
check "$(HOSTN=hostb J "const c = m.choose(m.snapshot()); console.log(c.job.id, c.mode)")" "k2 normal" "speculation off: the next train is gated normally"
check "$(OPENWOP_GATE_POOL_SPECULATE=on HOSTN=hostb J "const c = m.choose(m.snapshot()); console.log(c.job.id, c.mode, c.prefix?.id)")" "k2 spec k1" "speculation on: gated on top of the running train"
check "$(OPENWOP_GATE_POOL_SPECULATE=on HOSTN=hosta J "const c = m.choose(m.snapshot()); console.log(c.job.id, c.mode)")" "k2 normal" "  ...never on top of this machine's own train"

echo "▶ decide: a red pair of halves, exactly once"
freshgcs
for side in l r; do P enqueue --prs "$([ $side = l ] && echo 1,2 || echo 3,4)" --id "p.$side" >/dev/null; done
# make them children of p (rewrite the job records as the split would have)
for side in l r; do node -e "const f='$TMP/gcs/pool__jobs__p.$side.json';const j=JSON.parse(require('fs').readFileSync(f));j.parent='p';j.side='$side'==='l'?'left':'right';require('fs').writeFileSync(f,JSON.stringify(j)+String.fromCharCode(10))"; done
J "m.createOnly('done/p.l.json', {result:'RED'}); m.createOnly('done/p.r.json', {result:'RED'})" >/dev/null
for h in h1 h2 h3; do ( HOSTN=$h J "console.log(m.decide(m.snapshot(), 'p'))" > "$TMP/dec-$h" ) & done; wait
check "$(cat "$TMP"/dec-h* | grep -c stop-both-red)" 1 "both halves red: STOP, decided by exactly one of three machines"
check "$(ls "$TMP/gcs" | grep -c '^pool__jobs__p\.[lr]\.[lr]\.json$')" 0 "  ...and nothing is split further"
freshgcs
for side in l r; do P enqueue --prs "$([ $side = l ] && echo 1,2 || echo 3,4)" --id "q.$side" >/dev/null; node -e "const f='$TMP/gcs/pool__jobs__q.$side.json';const j=JSON.parse(require('fs').readFileSync(f));j.parent='q';j.side='$side'==='l'?'left':'right';require('fs').writeFileSync(f,JSON.stringify(j)+String.fromCharCode(10))"; done
J "m.createOnly('done/q.l.json', {result:'RED'}); m.createOnly('done/q.r.json', {result:'GREEN'})" >/dev/null
check "$(J "console.log(m.decide(m.snapshot(), 'q'))" | tail -1)" split "one half red, the other green: split the red half"
check "$(ls "$TMP/gcs" | grep -cE '^pool__jobs__q\.l\.[lr]\.json$')" 2 "  ...into two new jobs"
check "$(J "console.log(m.decide(m.snapshot(), 'q'))")" null "  ...once"

[ "${GATE_POOL_QUICK:-0}" = 1 ] && { echo; echo "gate-pool (quick): $pass passed, $fail failed"; [ "$fail" -eq 0 ]; exit; }

only() { [ -z "${GATE_POOL_ONLY:-}" ] || [ "$GATE_POOL_ONLY" = "$1" ]; }
# ── two machines, real merge-train ──────────────────────────────────────────
setup() { # setup <n PRs> — origin with PRs 1..n; PR #3 adds BREAK
  rm -rf "$TMP/origin.git" "$TMP"/m* "$TMP/fake" "$TMP/seed"; mkdir -p "$TMP/fake"; freshgcs
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/seed" 2>/dev/null
  ( cd "$TMP/seed"
    mkdir -p backend/typescript frontend/react; echo '{}' > backend/typescript/package-lock.json; echo '{}' > frontend/react/package-lock.json
    printf 'node_modules/\n' > .gitignore; echo base > base.txt
    G add -A && G commit -qm base && G push -q origin main
    for n in $(seq 1 "$1"); do
      G checkout -q -b "pr$n" main; echo "$n" > "f$n.txt"; [ "$n" = 3 ] && echo boom > BREAK
      G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
    done ) >/dev/null 2>&1
  for m in mA mB; do
    G clone -q "$TMP/origin.git" "$TMP/$m" 2>/dev/null
    mkdir -p "$TMP/$m/scripts/lib"
    cp "$SRC/scripts/merge-train.sh" "$TMP/$m/scripts/"
    cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/remote-gate-train.sh" "$TMP/$m/scripts/lib/"
    cp "$SRC/scripts/lib/gate-pool.mjs" "$SRC/scripts/lib/gate-pool-hook.sh" "$TMP/$m/scripts/lib/"
    cp "$ROOT/scripts/lib/gcloud-storage.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$TMP/$m/scripts/lib/"   # gate-pool.mjs imports it, and it imports entry-module (#6524)
    printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/$m/scripts/release-freeze.sh"
  done
}
# machine <clone> <host> <rounds> — a worker loop: sync, claim one job, repeat
machine() {
  local i
  for i in $(seq 1 "$3"); do
    ( cd "$TMP/$1" && OPENWOP_GATE_POOL_HOST="$2" OPENWOP_GATE_POOL_SYNC=on RELEASE_FREEZE_REPO=fixture/repo node scripts/lib/gate-pool.mjs worker ) >> "$TMP/$1.log" 2>&1
    sleep 0.3
  done
}
landed() { git --git-dir="$TMP/origin.git" ls-tree --name-only main | tr '\n' ' '; }
heartbeat_both() { for h in macA macB; do J "m.createOnly('machines/$h.json', {host:'$h', at:new Date().toISOString(), ready:true})" >/dev/null; done; }

if only 0; then
echo "▶ two machines drain a queue (real merge-train, exact-tree landing)"
setup 4
P enqueue --prs 1,2 --id t1 >/dev/null; P enqueue --prs 4 --id t2 >/dev/null
FAKE_GATE_SLEEP=1 machine mA macA 3 & FAKE_GATE_SLEEP=1 machine mB macB 3 & wait
files="$(landed)"
for f in f1.txt f2.txt f4.txt; do case "$files" in *"$f"*) ok "$f landed";; *) bad "$f did not land (main: $files)";; esac; done
for j in t1 t2; do check "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__$j.json')).result)" 2>/dev/null)" GREEN "job $j is done GREEN"; done
check "$(ls "$TMP/gcs" | grep -c '^pool__land__.*\.json$')" 2 "one land token per job"
check "$(sort "$TMP/fake/merges" | uniq -d | wc -l | tr -d ' ')" 0 "no PR was merged twice"
logs="$(cat "$TMP/mA.log" "$TMP/mB.log")"
hasnt "$logs" 'NOT the gated tree' "every landing left main at a gated tree"
has "$logs" 'claimed t1' "a machine claimed t1"; has "$logs" 'claimed t2' "a machine claimed t2"

fi
if only 1; then
echo "▶ parallel bisect: a red pair is split, halves gated on both machines"
setup 6
export OPENWOP_GATE_POOL_PARALLEL_BISECT=on OPENWOP_GATE_POOL_MACHINE_LIVE_MIN=600
heartbeat_both
P enqueue --prs 3,5 --id b1 >/dev/null
machine mA macA 1
check "$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__b1.json'));console.log(d.result, d.split)")" "RED true" "the pair gated once with --no-bisect is RED and marked split"
check "$(ls "$TMP/gcs" | grep -cE '^pool__jobs__b1\.[lr]\.json$')" 2 "  ...into two half jobs"
heartbeat_both
machine mA macA 2 & machine mB macB 2 & wait
files="$(landed)"
case "$files" in *f5.txt*) ok "the green half (#5) landed";; *) bad "#5 did not land (main: $files)";; esac
case "$files" in *BREAK*|*f3.txt*) bad "the red half (#3) landed";; *) ok "the red half (#3) did not land";; esac
check "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__b1.l.json')).result)")" RED "#3's half is RED (the culprit)"
check "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__decide__b1.json')).action)")" none "the pair was decided once: nothing more to split"
unset OPENWOP_GATE_POOL_PARALLEL_BISECT

fi
if only 2; then
echo "▶ speculation: train k+1 gated on top of train k lands without a re-gate"
setup 4
export OPENWOP_GATE_POOL_SPECULATE=on
P enqueue --prs 1 --id s1 >/dev/null; P enqueue --prs 2 --id s2 >/dev/null
FAKE_GATE_SLEEP=3 machine mA macA 1 &
for _ in $(seq 1 50); do grep -q 'claimed s1' "$TMP/mA.log" 2>/dev/null && break; sleep 0.1; done
FAKE_GATE_SLEEP=1 machine mB macB 1; wait
files="$(landed)"
case "$files" in *f1.txt*f2.txt*) ok "both trains landed";; *) bad "main: $files";; esac
has "$(cat "$TMP/mB.log")" 'SPECULATIVELY on top of s1' "macB claimed s2 speculatively on s1"
check "$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__s2.json'));console.log(d.result, d.mode)")" "GREEN spec" "s2 landed as a speculative train"
check "$(grep -c 'mB-pool-train' "$TMP/fake/gates")" 1 "  ...with ONE gate (no re-gate after s1 moved main)"
check "$(git --git-dir="$TMP/origin.git" rev-parse 'main^{tree}')" "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__s2.json')).tree)")" "  ...and main's tree IS its gated tree"

fi
if only 3; then
echo "▶ speculation on a red prefix: re-queued, then gated on its own"
setup 4
P enqueue --prs 3 --id r1 >/dev/null; P enqueue --prs 4 --id r2 >/dev/null
FAKE_GATE_SLEEP=2 machine mA macA 1 &
for _ in $(seq 1 50); do grep -q 'claimed r1' "$TMP/mA.log" 2>/dev/null && break; sleep 0.1; done
machine mB macB 1; wait
has "$(cat "$TMP/mB.log")" 're-queued' "the speculative train on a red prefix is re-queued"
machine mB macB 1
files="$(landed)"
case "$files" in *f4.txt*) ok "#4 landed after gating on its own";; *) bad "#4 did not land (main: $files)";; esac
case "$files" in *BREAK*) bad "the red prefix landed";; *) ok "the red prefix did not land";; esac
check "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__done__r2.json')).mode)")" normal "  ...as a normal (non-speculative) train"
unset OPENWOP_GATE_POOL_SPECULATE

fi
if only 6; then
echo "▶ the speculative lander: main moved after the prefix, or fetch failed → re-queue, merge nothing"
setup 4
GA="$TMP/mA/scripts/lib/gate-pool.mjs"
JA() { ( cd "$TMP/mA" && OPENWOP_GATE_POOL_HOST=macA node --input-type=module -e "const m = await import('$GA'); $1" 2>&1 ); }
P enqueue --prs 2 --id sp >/dev/null
JA "m.claim('sp')" >/dev/null
git -C "$TMP/mA" fetch -q origin
PREFIX_TREE="$(git -C "$TMP/mA" rev-parse 'origin/main^{tree}')"   # as if the prefix just landed
HEAD2="$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr2)"
SPEC="{prefixTree:'$PREFIX_TREE', tree:'0000000000000000000000000000000000000000', heads:{2:'$HEAD2'}}"
# a peer lands a commit on main after the prefix
( G clone -q "$TMP/origin.git" "$TMP/peer" && cd "$TMP/peer" && echo peer > peer.txt && G add peer.txt && G commit -qm peer && G push -q origin main ) >/dev/null 2>&1
out="$(JA "const r = m.finishSpec({id:'sp', prs:[2]}, {epoch:1}, $SPEC, 'pfx'); console.log('RESULT', r.result)")"
has "$out" 'RESULT REQUEUE' "main moved after the prefix: REQUEUE"
check "$(node -e "const l=JSON.parse(require('fs').readFileSync('$TMP/gcs/pool__leases__sp.json'));console.log(l.released, l.noSpec)")" "true true" "  ...the lease is released with noSpec (gated normally next)"
[ -f "$TMP/fake/merges" ] && bad "  ...something merged: $(cat "$TMP/fake/merges")" || ok "  ...and nothing merged"
[ -f "$TMP/gcs/pool__land__sp.json" ] && bad "  ...a land token was taken" || ok "  ...and no land token was taken"
JA "m.claim('sp')" >/dev/null
git -C "$TMP/mA" fetch -q origin; PREFIX_TREE="$(git -C "$TMP/mA" rev-parse 'origin/main^{tree}')"
git -C "$TMP/mA" remote set-url origin "$TMP/no-such-origin.git"
out="$(JA "const r = m.finishSpec({id:'sp', prs:[2]}, {epoch:2}, {prefixTree:'$PREFIX_TREE', tree:'x', heads:{2:'$HEAD2'}}, 'pfx'); console.log('RESULT', r.result, r.note)")"
git -C "$TMP/mA" remote set-url origin "$TMP/origin.git"
has "$out" 'RESULT REQUEUE git fetch origin failed' "a failed fetch re-queues instead of comparing a stale main"
[ -f "$TMP/fake/merges" ] && bad "  ...something merged" || ok "  ...and nothing merged"
fi
if only 4; then
echo "▶ a holder that loses its lease mid-gate lands nothing"
setup 2
P enqueue --prs 1 --id l1 >/dev/null
FAKE_GATE_SLEEP=4 machine mA macA 1 &
for _ in $(seq 1 80); do [ -f "$TMP/gcs/pool__leases__l1.json" ] && grep -q 'gating l1' "$TMP/mA.log" 2>/dev/null && break; sleep 0.1; done
# A peer re-claimed it after an expiry (simulated: the lease now names thief, epoch 2).
node -e "const f='$TMP/gcs/pool__leases__l1.json';const l=JSON.parse(require('fs').readFileSync(f));l.host='thief';l.epoch=2;require('fs').writeFileSync(f,JSON.stringify(l)+String.fromCharCode(10));require('fs').writeFileSync(f+'.gen','99')"
wait
has "$(cat "$TMP/mA.log")" 'LOST the lease on l1' "the holder noticed the lost lease"
case "$(landed)" in *f1.txt*) bad "#1 landed from a lost lease";; *) ok "nothing landed";; esac
[ -f "$TMP/gcs/pool__done__l1.json" ] && bad "a result was recorded for a lost lease" || ok "no result recorded (the job stays with its new holder)"

fi
if only 5; then
echo "▶ merge-train's land guard, run by hand with a pool job and no lease"
setup 2
out="$( cd "$TMP/mA" && OPENWOP_GATE_POOL_JOB=ghost OPENWOP_GATE_POOL_EPOCH=1 OPENWOP_GATE_POOL_HOST=macA RELEASE_FREEZE_REPO=fixture/repo OPENWOP_TRAIN_DIR="$TMP/mA-hand-train" bash ${GATE_POOL_TRACE:+-x} scripts/merge-train.sh 1 2>&1; echo "rc=$?")"
has "$out" 'REFUSING to land' "merge-train asks the pool and is refused"; has "$out" 'rc=1' "  ...exit 1"
case "$(landed)" in *f1.txt*) bad "it landed anyway";; *) ok "nothing landed";; esac

echo
fi
echo "gate-pool: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
