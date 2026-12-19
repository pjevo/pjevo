#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
# Keep the server running separately so a Vite restart never interrupts audio jobs.
if ! curl -q --max-time 3 -fsS http://127.0.0.1:4787/api/health | grep -q '"ok":true'; then
    echo "Start ./run.sh in a separate terminal first." >&2
    exit 1
fi
cd web
exec npm run dev -- --strictPort
