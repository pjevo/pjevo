#!/usr/bin/env bash
# Serve the existing build from disk. No installation, network checks or logins.
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
    --help|-h)
        echo "Usage: ./run.sh [--check]"
        echo "Defaults: PORT=4787 PJEVO_DATA=data PJEVO_TRANSCRIBE=1 PJEVO_LRCLIB=0 PJEVO_OFFLINE=0"
        exit 0 ;;
    --check|'') ;;
    *) echo "Usage: ./run.sh [--check]" >&2; exit 2 ;;
esac
# shellcheck source=env.sh
source ./env.sh
# This installation may opt its default desktop library into account mode.
if [[ -f .runtime/accounts.enabled && "${PJEVO_DATA:-data}" == data ]]; then
    export PJEVO_ACCOUNTS="${PJEVO_ACCOUNTS:-1}"
    # Keep the reviewer scoped to this desktop library. An explicit setting wins.
    if [[ "$PJEVO_ACCOUNTS" == 1 && -z "${PJEVO_PUBLIC_ORIGIN:-}" &&
          -z "${PJEVO_REVIEWER_ID+x}" && -f .runtime/reviewer.id ]]; then
        reviewer_id="$(<.runtime/reviewer.id)"
        if [[ "$reviewer_id" =~ ^[0-9a-f]{32}$ ]]; then
            export PJEVO_REVIEWER_ID="$reviewer_id"
        fi
    fi
    if [[ -z "${PJEVO_PUBLIC_ORIGIN:-}" && -f .runtime/allow-self-review ]]; then
        export PJEVO_ALLOW_SELF_REVIEW="${PJEVO_ALLOW_SELF_REVIEW:-1}"
    fi
fi
export PJEVO_TRANSCRIBE="${PJEVO_TRANSCRIBE:-1}"
export PJEVO_LRCLIB="${PJEVO_LRCLIB:-0}"

# Optional private desktop installation. Keep service-specific startup and
# credentials out of the application bundle and isolated test libraries.
local_provider=.runtime/provider
use_local_provider=0
# Older desktop libraries also need their catalog mapping when opened offline.
if [[ "${PJEVO_DATA:-data}" == data && -z "${PJEVO_PUBLIC_ORIGIN:-}" &&
      -z "${PJEVO_PROVIDER_PROFILE+x}" && -z "${PJEVO_PROVIDER_PROFILE_JSON+x}" &&
      -f "$local_provider/api" && -f "$HOME/.config/pjevo/profile.json" ]]; then
    export PJEVO_PROVIDER_PROFILE="$HOME/.config/pjevo/profile.json"
fi
if [[ "${PJEVO_DATA:-data}" == data && "${PJEVO_OFFLINE:-0}" != 1 &&
      -z "${PJEVO_PUBLIC_ORIGIN:-}" && -z "${PJEVO_PROVIDER_API+x}" &&
      -z "${PJEVO_PROVIDER_ORIGIN+x}" && -f "$local_provider/api" ]]; then
    PJEVO_PROVIDER_API="$(<"$local_provider/api")"
    PJEVO_PROVIDER_TOKEN="$(<"$local_provider/token")"
    export PJEVO_PROVIDER_API PJEVO_PROVIDER_TOKEN
    use_local_provider=1
fi

missing=0
tools=(server/target/release/pjevo .runtime/bin/ffmpeg .runtime/bin/ffprobe .runtime/env/bin/python)
files=(web/dist/index.html)
if [[ "${PJEVO_PROCESSOR_MODE:-embedded}" != attached ]]; then
    tools+=("$PJEVO_SPLIT")
    files+=("${ORT_DYLIB_PATH:-libonnxruntime}" "$PJEVO_MODELS/voc.onnx" "$PJEVO_MODELS/kara.onnx")
fi
if [[ "${PJEVO_OFFLINE:-0}" != 1 && -n "${PJEVO_PROVIDER_API:-}" ]] && ! command -v curl >/dev/null; then
    echo "Missing curl for the recording provider" >&2
    missing=1
fi
for tool in "${tools[@]}"; do
    if [[ ! -x "$tool" ]]; then
        echo "Missing executable: $tool" >&2
        missing=1
    fi
done
for file in "${files[@]}"; do
    if [[ ! -s "$file" ]]; then
        echo "Missing runtime file: $file" >&2
        missing=1
    fi
done
if [[ "$PJEVO_TRANSCRIBE" == 1 && "${PJEVO_PROCESSOR_MODE:-embedded}" != attached ]]; then
    # Normal startup checks presence only. --check verifies the weight digests.
    bash tools/repair-setup.sh "${1:---quick-check}" || missing=1
fi
if [[ $missing == 1 ]]; then
    echo "Run ./setup.sh to prepare Pjevo." >&2
    exit 1
fi
if [[ "${1:-}" == --check ]]; then
    echo "Pjevo runtime files ready."
    exit 0
fi
if [[ "$use_local_provider" == 1 && -x "$local_provider/ensure" ]]; then
    "$local_provider/ensure"
fi
exec ./server/target/release/pjevo
