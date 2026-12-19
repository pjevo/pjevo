#!/usr/bin/env bash
# Check the installed build before disturbing the current worker.
set -euo pipefail
cd "$(dirname "$0")"
./run.sh --check
./stop.sh
exec ./run.sh
