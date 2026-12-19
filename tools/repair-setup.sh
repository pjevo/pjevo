#!/usr/bin/env bash
# Shared local weights for transcription, alignment and repairs. Both checks are read-only.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
    --quick-check|--check|'') ;;
    *) echo "Usage: tools/repair-setup.sh [--check|--quick-check]" >&2; exit 2 ;;
esac
mode="${1:-}"
py=.runtime/env/bin/python
if [[ ! -x "$py" ]]; then
    echo "Install the Pjevo runtime first with ./setup.sh." >&2
    exit 1
fi
dir="${PJEVO_MODELS:-$PWD/.runtime/models}/whisper-turbo"
base="https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo/resolve/0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"
if [[ -z "$mode" ]]; then
    mkdir -p "$dir"
    cp tools/transcribe-WHISPER-LICENSE.txt "$dir/LICENSE"
fi
check() {
    "$py" -c 'import hashlib,sys
with open(sys.argv[1],"rb") as f: sys.exit(hashlib.file_digest(f,"sha256").hexdigest()!=sys.argv[2])' "$1" "$2"
}
fetch() {
    local path="$dir/$1"
    if [[ -s "$path" ]] && { [[ "$mode" == --quick-check ]] || check "$path" "$2"; }; then return; fi
    if [[ -n "$mode" ]]; then
        echo "Missing or invalid Whisper large-v3 turbo file: $path" >&2
        exit 1
    fi
    curl -q --retry 2 -fSL --max-time 1200 --connect-timeout 20 "$base/$1" -o "$path.partial"
    if ! check "$path.partial" "$2"; then
        echo "Checksum mismatch for $1. The existing model was left untouched." >&2
        exit 1
    fi
    mv "$path.partial" "$path"
}
fetch config.json b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e
fetch preprocessor_config.json 7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711
fetch tokenizer.json 297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd
fetch vocabulary.json c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1
fetch model.bin e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da
if [[ "$mode" != --quick-check ]]; then echo "Whisper large-v3 turbo weights verified."; fi
