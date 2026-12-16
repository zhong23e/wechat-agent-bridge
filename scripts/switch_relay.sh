#!/bin/bash
# Switch the WeChat relay backend between cloudflare and local.
# Usage: switch_relay.sh <cloudflare|local>
#
# What it does, in order:
#   1. Writes .relay-backend (read by start_poller.mjs, send_image.mjs,
#      qr_via_worker.mjs, poll_login.mjs and the keepalive cron) — written
#      FIRST so a racing keepalive restart picks up the new backend.
#   2. Stops the old poller (child poller.mjs + parent start_poller.mjs).
#   3. Starts the local relay (local target) or stops it (cloudflare target).
#   4. Restarts the poller against the new backend.
#   5. Verifies the new backend's /health reports logged_in=true and the
#      poller's WORKER_URL matches, and fails loudly if not.
#
# Safety: processes are found by exact argv match against /proc/<pid>/cmdline
# (pids_by_kind), never by a fuzzy pkill/pgrep pattern, and never by cwd —
# the keepalive cron starts the poller from a different working directory,
# so a cwd check would miss keeper-started pollers. Run this script by path
# (bash switch_relay.sh <target>).
set -euo pipefail
DIR="${MUSE_WECHAT_RELAY_DIR:-$HOME/workspace/muse-wechat-relay}"
LOCAL_URL=http://127.0.0.1:8787
CF_URL=https://muse-wechat-relay.example.workers.dev

target="${1:-}"
if [ "$target" != cloudflare ] && [ "$target" != local ]; then
  echo "usage: $0 <cloudflare|local>" >&2
  exit 2
fi

if [ "$target" = local ]; then BACKEND_URL="$LOCAL_URL"; else BACKEND_URL="$CF_URL"; fi

exec 9>"$DIR/.switch.lock"
flock -n 9 || { echo "another switch is running" >&2; exit 1; }

old_backend="$(cat "$DIR/.relay-backend" 2>/dev/null || true)"
case "$old_backend" in cloudflare|local) ;; *) old_backend=cloudflare ;; esac
switched=0

pids_by_kind() {
  local kind="$1" pid
  local -a argv
  for pid in $(ps -eo pid=); do
    argv=()
    # /proc entries can vanish between ps and the read (short-lived PIDs);
    # the [[ -r ]] pre-check plus stderr-first redirection keep that race silent.
    [[ -r "/proc/$pid/cmdline" ]] || continue
    mapfile -d '' -t argv 2>/dev/null < "/proc/$pid/cmdline" || continue
    [ "${#argv[@]}" -eq 2 ] || continue
    case "$kind" in
      child)
        if [ "${argv[0]}" = node ] && { [ "${argv[1]}" = "$DIR/poller.mjs" ] || [ "${argv[1]}" = poller.mjs ]; }; then
          echo "$pid"
        fi
        ;;
      parent)
        if [ "${argv[0]}" = node ] && { [ "${argv[1]}" = "$DIR/start_poller.mjs" ] || [ "${argv[1]}" = start_poller.mjs ]; }; then
          echo "$pid"
        fi
        ;;
      relay)
        if [ "${argv[0]}" = node ] && { [ "${argv[1]}" = "$DIR/local-relay.mjs" ] || [ "${argv[1]}" = local-relay.mjs ]; }; then
          echo "$pid"
        fi
        ;;
    esac
  done
}

stop_kind() {
  local kind="$1" pid alive i
  local -a pids=()
  mapfile -t pids < <(pids_by_kind "$kind")
  if [ "${#pids[@]}" -eq 0 ]; then return 0; fi
  kill "${pids[@]}" 2>/dev/null || true
  for i in {1..20}; do
    alive=0
    for pid in "${pids[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then alive=1; fi
    done
    if [ "$alive" -eq 0 ]; then return 0; fi
    sleep 0.25
  done
  kill -9 "${pids[@]}" 2>/dev/null || true
}

wait_health() {
  local url="$1" tries="${2:-15}" i
  for ((i=1; i<=tries; i++)); do
    if curl -fsS -m 5 "$url/health" | grep -Eq '"logged_in"[[:space:]]*:[[:space:]]*true'; then
      return 0
    fi
    sleep 1
  done
  return 1
}

rollback() {
  local rc=$?
  trap - EXIT
  if [ "$switched" != 1 ]; then
    echo "ERROR: switch failed, restoring backend=$old_backend" >&2
    printf '%s\n' "$old_backend" > "$DIR/.relay-backend" || true
    stop_kind child || true
    stop_kind parent || true
    if [ "$old_backend" = local ]; then
      # The cloudflare path stops the local relay after the config write;
      # rolling back to local must bring the relay back first, or the
      # restarted poller would point at a dead 127.0.0.1:8787.
      relay_pids=()
      mapfile -t relay_pids < <(pids_by_kind relay)
      if [ "${#relay_pids[@]}" -eq 0 ]; then
        ( cd "$DIR" && setsid nohup node local-relay.mjs >> "$DIR/local-relay.log" 2>&1 < /dev/null 9>&- & ) || true
        wait_health "$LOCAL_URL" 15 || true
      fi
    fi
    ( cd "$DIR" && setsid nohup node start_poller.mjs >> /tmp/poller-night.log 2>&1 < /dev/null 9>&- & ) || true
  fi
  exit "$rc"
}
trap rollback EXIT

# Pre-check the target backend first, then write the config atomically.
if [ "$target" = local ]; then
  relay_pids=()
  mapfile -t relay_pids < <(pids_by_kind relay)
  if [ "${#relay_pids[@]}" -eq 0 ]; then
    ( cd "$DIR" && setsid nohup node local-relay.mjs >> "$DIR/local-relay.log" 2>&1 < /dev/null 9>&- & )
  fi
  wait_health "$LOCAL_URL" 15 || { tail -20 "$DIR/local-relay.log" >&2 || true; exit 1; }
else
  wait_health "$CF_URL" 3 || { echo "ERROR: cloudflare /health failed" >&2; exit 1; }
fi

tmp="$DIR/.relay-backend.$$"
printf '%s\n' "$target" > "$tmp"
mv "$tmp" "$DIR/.relay-backend"

stop_kind child
stop_kind parent

if [ "$target" = cloudflare ]; then
  stop_kind relay
  if curl -fsS -m 2 "$LOCAL_URL/health" >/dev/null 2>&1; then
    echo "ERROR: local relay still answers on 8787" >&2
    exit 1
  fi
fi

( cd "$DIR" && setsid nohup node start_poller.mjs >> /tmp/poller-night.log 2>&1 < /dev/null 9>&- & )

pids=()
for i in {1..40}; do
  pids=()
  mapfile -t pids < <(pids_by_kind child)
  if [ "${#pids[@]}" -eq 1 ]; then break; fi
  sleep 0.5
done
if [ "${#pids[@]}" -ne 1 ]; then
  echo "ERROR: expected exactly one poller, got ${#pids[@]}" >&2
  exit 1
fi

poller_pid="${pids[0]}"
poller_url="$(tr '\0' '\n' < "/proc/$poller_pid/environ" 2>/dev/null | grep '^WORKER_URL=' | cut -d= -f2- || true)"
[ "$poller_url" = "$BACKEND_URL" ] || { echo "ERROR: poller WORKER_URL=$poller_url != $BACKEND_URL" >&2; exit 1; }
wait_health "$BACKEND_URL" 3 || { echo "ERROR: backend health failed" >&2; exit 1; }

switched=1
echo "switched to $target ($BACKEND_URL)"
