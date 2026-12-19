#!/usr/bin/env bash
# Double-click to open the existing local install in the default browser.
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
    for node_bin in "$HOME"/.nvm/versions/node/*/bin; do
        if [ -x "$node_bin/node" ]; then export PATH="$node_bin:$PATH"; fi
    done
fi
url="http://127.0.0.1:${PORT:-4787}"
ready() { curl -q --noproxy '*' --max-time 1 -fsS "$url/api/health" 2>/dev/null | grep -q '"name":"Pjevo"'; }
if ready; then open "$url"; exit 0; fi
./run.sh --check
( for _ in {1..75}; do if ready; then open "$url"; break; fi; sleep .2; done ) &
echo "Leave this window open while singing. Press Control-C to stop Pjevo."
exec ./run.sh
