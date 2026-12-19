#!/usr/bin/env bash
# Stop only the server listening in this working copy on the requested port.
set -eu
cd "$(dirname "$0")"
port="${PORT:-4787}"
[[ "$port" =~ ^[0-9]+$ ]] || exit 2
pid="$(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
if [[ -z "$pid" ]]; then echo "Pjevo is already stopped."; exit 0; fi
if ! [[ "$pid" =~ ^[0-9]+$ ]] ||
   [[ "$(ps -p "$pid" -o comm=)" != './server/target/release/pjevo' ]] ||
   ! lsof -nP -a -p "$pid" -d cwd -Fn | grep -Fxq "n$(pwd -P)"; then
   echo "The process on port $port does not match this installation. Left it running." >&2
   exit 1
fi
read_api() { curl -q --noproxy '*' --max-time 5 -fsS "http://127.0.0.1:$port/api/$1"; }
health="$(read_api health)"
if [[ "$health" != *'"resumableUpdates":true'* ]]; then
    # Older releases cannot drain running downloads or stop child processes.
    songs="$(read_api songs)"
    repairs="$(read_api repairs)"
    if [[ "$songs" == *'"status":"processing"'* || "$repairs" =~ \"status\":\"(processing|queued)\" ]]; then
        echo "This older server needs to finish its pending requests before it can stop safely." >&2
        exit 1
    fi
fi
echo "Pausing Pjevo and finishing any active downloads…"
kill -TERM "$pid"
deadline=$((SECONDS + 270))
while kill -0 "$pid" 2>/dev/null; do
    if (( SECONDS >= deadline )); then
        echo "Pjevo is still shutting down. Check its log before starting another instance." >&2
        exit 1
    fi
    sleep .1
done
echo "Pjevo stopped."
