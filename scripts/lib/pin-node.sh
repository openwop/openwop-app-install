# shellcheck shell=bash
# pin_node <repo-root> — put the Node major that <repo-root>/.nvmrc names first on
# PATH, from nvm, when the node already on PATH is a different major.
#
# WHY (MEASURED 2026-11-30): launchd's PATH starts /opt/homebrew/bin, whose node is
# v23.6.1; this repo pins 22 (.nvmrc). Node 23's bundled zlib writes different gzip
# bytes, so test-gate-tooling.sh's golden remote-gate payload sha (b76d3d2b…, which
# node 20, 22 and 24 all build) reads cac5677b… and every night-window gate went red
# in ~2 minutes on unchanged main. A native module installed under one major and
# loaded under another fails the same silent way (release-manager skill, "one Node
# version for installation and execution"). So the train and the gate both pin.
#
# No-op when the majors already match, when .nvmrc is missing, or with
# OPENWOP_NODE_PIN=off. When no matching nvm install exists it WARNS and leaves
# PATH alone: the gate then runs, and says why a red may be the runtime.
pin_node() {
  local root="$1" want have dir best=""
  [ "${OPENWOP_NODE_PIN:-on}" != off ] || return 0
  [ -r "$root/.nvmrc" ] || return 0
  want="$(tr -dc '0-9.' < "$root/.nvmrc" | cut -d. -f1)"
  [ -n "$want" ] || return 0
  have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none)"
  [ "$have" = "$want" ] && return 0
  for dir in $(ls -d "${NVM_DIR:-$HOME/.nvm}"/versions/node/v"$want".*/bin 2>/dev/null | sort -V); do
    [ -x "$dir/node" ] && best="$dir"   # sorted by version; keep the last (newest)
  done
  if [ -z "$best" ]; then
    echo "pin-node: WARNING node on PATH is v$have but .nvmrc pins $want, and no nvm v$want is installed — a red may be the runtime (nvm install $want)" >&2
    return 0
  fi
  export PATH="$best:$PATH"
  echo "pin-node: node v$have on PATH, .nvmrc pins $want — using $("$best/node" --version) from $best" >&2
}
