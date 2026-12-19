#!/usr/bin/env bash
# Run from the project directory. Relative destinations are relative to the project.
set -eu
cd "$(dirname "$0")"
source ./env.sh
exec .runtime/env/bin/python tools/backup.py "$@"
