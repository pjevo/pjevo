#!/usr/bin/env bash
# Source this file from the Pjevo project directory to run the tools by hand.
# Keep exported settings from older launchers, including custom data paths
# and offline mode. Explicit Pjevo settings always win, even when empty.
if env | grep '^CHORUS_' >/dev/null; then
    for _pjevo_key in ACCELERATOR ASTRA CHECKPOINT DATA DOWNLOADS LRCLIB MODELS OFFLINE \
        OVERLAP REPAIR_PROGRESS SINGER_DEVICE SPLIT THREADS TRANSCRIBE WHISPER_DEVICE \
        WHISPER_LANGUAGE WORKER_IDLE_SECONDS; do
        if ! printenv "PJEVO_$_pjevo_key" >/dev/null && _pjevo_value="$(printenv "CHORUS_$_pjevo_key")"; then
            export "PJEVO_$_pjevo_key=$_pjevo_value"
        fi
    done
    unset _pjevo_key _pjevo_value
fi
_pjevo_dir="$(cd "$(dirname "${BASH_SOURCE:-env.sh}")" && pwd -P)"
_pjevo_runtime="$_pjevo_dir/.runtime"
case "$PATH" in
    "$_pjevo_runtime/bin:$_pjevo_runtime/env/bin:"*) ;;
    *) export PATH="$_pjevo_runtime/bin:$_pjevo_runtime/env/bin:$PATH" ;;
esac
export PJEVO_MODELS="${PJEVO_MODELS:-$_pjevo_runtime/models}"
export PJEVO_SPLIT="${PJEVO_SPLIT:-$_pjevo_dir/separator/target/release/pjevo-split}"
# onnxruntime wheels use different versioned library filenames on macOS and Linux.
if [[ -z "${ORT_DYLIB_PATH:-}" && -d "$_pjevo_runtime/env/lib" ]]; then
    ORT_DYLIB_PATH="$(find "$_pjevo_runtime/env/lib" -type f \( \
        -name 'libonnxruntime.dylib' -o -name 'libonnxruntime.*.dylib' -o \
        -name 'libonnxruntime.so' -o -name 'libonnxruntime.so.*' \) -print | sed -n '1p')"
    export ORT_DYLIB_PATH
fi
if [[ -x "$_pjevo_runtime/toolchain/cargo/bin/cargo" ]]; then
    export RUSTUP_HOME="$_pjevo_runtime/toolchain/rustup"
    export CARGO_HOME="$_pjevo_runtime/toolchain/cargo"
    export PATH="$CARGO_HOME/bin:$PATH"
fi
unset _pjevo_runtime _pjevo_dir
