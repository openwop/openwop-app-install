#!/usr/bin/env bash
# Behaviour test for the SPA shell probe of scripts/verify-deploy.sh
# (scripts/lib/spa-shell-probe.sh, ADR 1224 D3 / P2).
#
# A loopback stub plays the deployed app. `/` always names one bundle; how the
# bundle answers depends on the stub's mode:
#   good      always JavaScript
#   third     every third bundle request answers text/html (one stale
#             instance in three behind the load balancer)
#   late      the first two bundle requests answer text/html, then JavaScript
#             (the normal post-deploy window)
#   noref     `/` names no bundle at all
#
# A last arm sets SPA_SHELL_INTERVAL_S=0: without the clamp to 1 s the probe
# divides by zero (`budget / every`) and never answers.
#
# Every arm can fail. The "third" arm is the sabotage of ADR 1224 P2: restore
# "stop at the first good answer" and it passes, so this test goes red.
#
#   bash scripts/test-verify-deploy-shell.sh

set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
STUB_PID=""
trap 'rm -rf "$TMP"; [ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null' EXIT

pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected $2, got $3)"; fi; }

cat > "$TMP/stub.py" <<'PY'
import http.server, sys, os
mode_file, port_file = sys.argv[1], sys.argv[2]
count = {"n": 0}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, ctype, body):
        b = body.encode()
        self.send_response(200); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b))); self.end_headers()
        if self.command != "HEAD": self.wfile.write(b)
    def do_HEAD(self): self.do_GET()
    def do_GET(self):
        mode = open(mode_file).read().strip()
        if self.path.startswith("/?") or self.path == "/":
            if mode == "noref": return self.reply("text/html", "<html><body>no bundle</body></html>")
            return self.reply("text/html", '<html><script type="module" src="/assets/index-AbC123.js"></script></html>')
        if self.path.startswith("/assets/index-AbC123.js"):
            count["n"] += 1
            n = count["n"]
            stale = (mode == "third" and n % 3 == 0) or (mode == "late" and n <= 2)
            if stale: return self.reply("text/html", "<html>spa rewrite</html>")
            return self.reply("text/javascript", "export {}")
        self.send_response(404); self.end_headers()
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(s.server_port))
s.serve_forever()
PY

start_stub() {
  if [ -n "$STUB_PID" ]; then kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null; fi; STUB_PID=""
  echo "$1" > "$TMP/mode"; rm -f "$TMP/port"
  python3 -I "$TMP/stub.py" "$TMP/mode" "$TMP/port" & STUB_PID=$!
  for _ in $(seq 1 50); do [ -s "$TMP/port" ] && break; sleep 0.1; done
  BASE="http://127.0.0.1:$(cat "$TMP/port")"
}

# shellcheck source=lib/spa-shell-probe.sh
. "$SRC/scripts/lib/spa-shell-probe.sh"
# Interval 1 s, budget 12 s: the full streak of 6 fits, so the arms are fast.
probe() { SPA_SHELL_INTERVAL_S=1 SPA_SHELL_BUDGET_S="${1:-12}" spa_shell_probe "$BASE"; echo $?; }

echo "spa shell probe (ADR 1224 P2)"

start_stub good
rc=$(probe); check "good: passes" 0 "$rc"
r=$( SPA_SHELL_INTERVAL_S=1 SPA_SHELL_BUDGET_S=12 spa_shell_probe "$BASE"; echo "$SPA_SHELL_NEED|$SPA_SHELL_LAST_BAD" )
check "good: asks for 6 in a row and saw no bad answer" "6|" "$r"

start_stub third
r=$( SPA_SHELL_INTERVAL_S=1 SPA_SHELL_BUDGET_S=12 spa_shell_probe "$BASE"; echo "$?|$SPA_SHELL_WHY" )
check "third: one stale answer in three fails (sabotage: stop at the first good answer)" 1 "${r%%|*}"
case "$r" in *"served as 'text/html"*) ok "third: names the stale bundle answer";; *) bad "third: reason missing ($r)";; esac

start_stub late
r=$( SPA_SHELL_INTERVAL_S=1 SPA_SHELL_BUDGET_S=12 spa_shell_probe "$BASE"; echo "$?|$SPA_SHELL_LAST_BAD" )
check "late: converges after the window" 0 "${r%%|*}"
lb="${r#*|}"
# Nominally 1 s (the second answer is bad, 1 s after the first). The upper bound
# is 6 s, not 3, so a loaded machine's slow curls do not redden it.
if [ -n "$lb" ] && [ "$lb" -ge 1 ] && [ "$lb" -le 6 ]; then ok "late: reports the last bad answer ($lb s)"; else bad "late: last bad answer should be 1–6 s, got '$lb'"; fi

start_stub noref
rc=$(probe); check "noref: a shell with no bundle reference fails" 1 "$rc"

start_stub good
r=$( SPA_SHELL_INTERVAL_S=5 SPA_SHELL_BUDGET_S=0 spa_shell_probe "$BASE"; echo "$?|$SPA_SHELL_NEED" )
check "budget 0 (the gate-test stubs): one good look passes" "0|1" "$r"

start_stub good
r=$( SPA_SHELL_INTERVAL_S=0 SPA_SHELL_BUDGET_S=12 spa_shell_probe "$BASE" 2>&1; echo "$?|$SPA_SHELL_NEED" )
check "interval 0: clamped to 1 s, so no division by zero and the full streak is asked for" "0|6" "$r"

echo
echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ]
