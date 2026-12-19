# Cloudflare Containers run linux/amd64. Compile natively on Apple Silicon too.
FROM --platform=$BUILDPLATFORM rust:1.100-bookworm AS api
ARG BUILDARCH
RUN if [ "$BUILDARCH" != amd64 ]; then \
      dpkg --add-architecture amd64 && apt-get update \
      && apt-get install -y --no-install-recommends gcc-x86-64-linux-gnu libc6-dev-amd64-cross libssl-dev:amd64 pkg-config \
      && rustup target add x86_64-unknown-linux-gnu; fi
WORKDIR /app
COPY server/ ./server/
COPY tools/*.py ./tools/
ENV PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_PATH=/usr/lib/x86_64-linux-gnu/pkgconfig \
    CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc
RUN cargo build --jobs 2 --target x86_64-unknown-linux-gnu --locked --release --manifest-path server/Cargo.toml

FROM python:3.13-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* && useradd --create-home --uid 10001 pjevo \
    && install -d -o pjevo /data
WORKDIR /app
COPY tools/setup-requirements.txt /tmp/dependencies.txt
RUN grep -E '^(requests|websockets)' /tmp/dependencies.txt >/tmp/host.txt \
    && pip install --no-cache-dir -r /tmp/host.txt aiohttp==3.14.5
# Rust hashes these scripts to version model outputs. Inference runs on the Mac.
COPY tools/align_lyrics.py tools/singers.py tools/split_vocals.py tools/vocal_doubles.py ./tools/
COPY tools/rate_limits.py ./tools/
COPY tools/musicbrainz/*.py ./tools/musicbrainz/
COPY workers/transfer.py workers/transfer.py
COPY server/gateway.py server/gateway.py
COPY --from=api /app/server/target/x86_64-unknown-linux-gnu/release/pjevo /usr/local/bin/pjevo
COPY infra/host/*.py infra/host/
ENV PJEVO_DATA=/data PJEVO_PROCESSOR_MODE=attached PJEVO_ASTRA=off PJEVO_TRANSCRIBE=1 \
    PJEVO_REMOTE_RECIPE=turbo-singer-v1 PYTHONDONTWRITEBYTECODE=1 PJEVO_BLOB_ORIGIN=http://127.0.0.1:4791
USER pjevo
CMD ["python", "-m", "infra.host.start"]
