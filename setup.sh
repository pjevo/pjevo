#!/usr/bin/env bash
# Rebuild the local app and optional demo library. Does not launch the server.
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
    --help|-h)
        echo "Usage: ./setup.sh [--demo]"
        echo "Requires Node.js 22.12+ (or 20.19+), npm, uv, curl and a C toolchain."
        echo "Use --demo to download and separate the sample songs. Existing songs are kept."
        exit 0 ;;
    --demo|'') ;;
    *) echo "Usage: ./setup.sh [--demo]" >&2; exit 2 ;;
esac
for tool in node npm uv curl cc; do
    if ! command -v "$tool" >/dev/null; then
        echo "Setup requires $tool. See ./setup.sh --help." >&2
        exit 1
    fi
done
if ! node -e 'const [m,n]=process.versions.node.split(".").map(Number);process.exit((m===20&&n>=19)||m>22||(m===22&&n>=12)?0:1)'; then
    echo "Use Node.js 22.12+ or 20.19+ to build the web client." >&2
    exit 1
fi
runtime="$PWD/.runtime"
mkdir -p "$runtime"/{bin,models,tmp}
export TMPDIR="$runtime/tmp"
export UV_CACHE_DIR="$runtime/uvcache"
export npm_config_cache="$runtime/npm-cache"
export npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false

echo "Preparing local Python tools…"
py="$runtime/env/bin/python"
if [[ ! -x "$py" ]]; then
    # Prefer an existing interpreter. Put any downloaded interpreter inside this project.
    if ! interpreter="$(uv python find --no-project --system --no-python-downloads 3.13 2>/dev/null)"; then
        export UV_PYTHON_INSTALL_DIR="$runtime/python"
        uv python install --no-bin 3.13
        interpreter="$(uv python find --no-project --system 3.13)"
    fi
    uv venv --relocatable --python "$interpreter" "$runtime/env"
fi
uv pip install --python "$py" --only-binary=:all: --requirement tools/setup-requirements.txt

echo "Preparing FFmpeg and FFprobe…"
cp tools/setup-media/package.json tools/setup-media/package-lock.json "$runtime/"
(
    cd "$runtime"
    npm ci --include=optional --ignore-scripts
    platform="$(node -p "process.platform + '-' + process.arch")"
    for tool in ffmpeg ffprobe; do
        binary="node_modules/@$tool-installer/$platform/$tool"
        if [[ ! -f "$binary" ]]; then
            echo "Missing $tool for $platform. Check npm optional dependencies." >&2
            exit 1
        fi
        chmod +x "$binary"
        ln -sfn "../$binary" "bin/$tool"
        "bin/$tool" -version >/dev/null
    done
)
# shellcheck source=env.sh
source ./env.sh
if [[ ! -s "${ORT_DYLIB_PATH:-}" ]]; then
    echo "Could not locate ONNX Runtime in the Python environment." >&2
    exit 1
fi

echo "Verifying the vocal separation and voice analysis models…"
mkdir -p "$PJEVO_MODELS"
sha256() {
    "$py" -c 'import hashlib,sys
with open(sys.argv[1],"rb") as f: print(hashlib.file_digest(f, "sha256").hexdigest())' "$1"
}
fetch_model() {
    local file="$PJEVO_MODELS/$1" upstream="$2" expected="$3"
    local base="${4:-https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models}"
    if [[ -s "$file" && "$(sha256 "$file")" == "$expected" ]]; then return; fi
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 240 "$base/$upstream" -o "$file.partial"
    if [[ "$(sha256 "$file.partial")" != "$expected" ]]; then
        echo "Checksum mismatch for $upstream. The existing model was left untouched." >&2
        exit 1
    fi
    mv "$file.partial" "$file"
}
fetch_model kara.onnx UVR_MDXNET_KARA_2.onnx bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4
fetch_model voc.onnx UVR-MDX-NET-Voc_FT.onnx 534b2070fcc7df514b13ef660dc8cbb328679c2374d04354a5c42bb14ecce111

fetch_model singer.onnx wespeaker_en_voxceleb_resnet34_LM.onnx ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models

echo "Preparing offline lyric transcription…"
bash tools/transcribe-setup.sh

rust_available() {
    command -v cargo >/dev/null && rustc --version 2>/dev/null | \
        awk -F '[ .]' 'NR==1 { ok=($2>1 || ($2==1 && $3>=92)) } END { exit !ok }'
}
if ! rust_available; then
    echo "Installing a project-local Rust toolchain…"
    export RUSTUP_HOME="$runtime/toolchain/rustup" CARGO_HOME="$runtime/toolchain/cargo"
    curl -fsSL --proto '=https' --tlsv1.2 --retry 2 https://sh.rustup.rs -o "$runtime/rustup-init.sh"
    RUSTUP_INIT_SKIP_PATH_CHECK=yes sh "$runtime/rustup-init.sh" \
        -y --profile minimal --no-modify-path --default-toolchain stable
    export PATH="$CARGO_HOME/bin:$PATH"
fi
if [[ -x "$runtime/toolchain/cargo/bin/cargo" ]]; then
    export CARGO_HOME="$runtime/toolchain/cargo"
else
    export CARGO_HOME="$runtime/cargo-cache"
fi
for crate in separator server; do
    echo "Compiling ${crate}..."
    cargo build --locked --release --manifest-path "$crate/Cargo.toml" --target-dir "$PWD/$crate/target"
done

echo "Building the web client…"
(
    cd web
    npm ci --include=dev --include=optional --ignore-scripts
    npm run build
)
./run.sh --check
if [[ "${1:-}" == --demo ]]; then
    echo "Preparing demo songs. Source separation can take several minutes per recording."
    "$py" tools/seed.py
fi
echo "Ready. Start Pjevo with ./run.sh"
