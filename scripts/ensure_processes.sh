#!/bin/bash
# ensure_processes.sh — make sure exactly one poller is running,
# under the SAME flock lock switch_relay.sh uses.
#
# Why: the keeper used to start a missing poller directly, without the
# switch lock. If a switch was in progress (it had just stopped the old
# poller and not yet started the new one), a concurrent keeper run could
# see "no poller" and start a second one. Holding the switch lock across
# the check+start makes the keeper's restart atomic with respect to a
# switch, so two pollers can never be created this way.
#
# If the lock is held (a switch is running), exit quietly with 0 — the
# switch will start its own poller, and the next keeper run will verify.
# Processes are found by exact argv match against /proc/<pid>/cmdline
# (same as switch_relay.sh), never by fuzzy pkill/pgrep.
#
# NOTE (2026-11-06): reply-daemon removed at the operator's request — the keeper
# replies to all messages again, like before the daemon. This script no
# longer manages the daemon. (The old daemon section also had a hang: the
# script once stayed alive ~18 min after starting the daemon, holding the
# switch lock; removing the daemon removes that path.)
set -euo pipefail
DIR="${MUSE_WECHAT_RELAY_DIR:-$HOME/workspace/muse-wechat-relay}"

exec 9>"$DIR/.switch.lock"
flock -n 9 || exit 0

pids_by_kind() {
  local kind="$1" pid
  local -a argv
  for pid in $(ps -eo pid=); do
    argv=()
    [[ -r "/proc/$pid/cmdline" ]] || continue
    mapfile -d '' -t argv 2>/dev/null < "/proc/$pid/cmdline" || continue
    [ "${#argv[@]}" -eq 2 ] || continue
    case "$kind" in
      poller)
        if [ "${argv[0]}" = node ] && { [ "${argv[1]}" = "$DIR/poller.mjs" ] || [ "${argv[1]}" = poller.mjs ]; }; then
          echo "$pid"
        fi
        ;;
    esac
  done
}

# Poller: start only if none is running.
poller_pids=()
mapfile -t poller_pids < <(pids_by_kind poller)
if [ "${#poller_pids[@]}" -eq 0 ]; then
  ( cd "$DIR" && setsid nohup node start_poller.mjs >> /tmp/poller-night.log 2>&1 < /dev/null 9>&- & )
  echo "started poller"
elif [ "${#poller_pids[@]}" -gt 1 ]; then
  echo "WARNING: ${#poller_pids[@]} pollers running (${poller_pids[*]}), leaving them alone" >&2
fi
