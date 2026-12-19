#!/usr/bin/env bash
# Install the local transcription and alignment models into Pjevo's runtime.
set -euo pipefail
cd "$(dirname "$0")/.."
py="$PWD/.runtime/env/bin/python"
if [[ ! -x "$py" ]]; then
    echo "Install the Pjevo runtime before configuring local transcription." >&2
    exit 1
fi
export UV_CACHE_DIR="${UV_CACHE_DIR:-$PWD/.runtime/uvcache-transcribe}"
uv pip install --python "$py" --only-binary=:all: faster-whisper==1.2.1 ctranslate2==4.9.4 soundfile scipy

bash tools/repair-setup.sh
