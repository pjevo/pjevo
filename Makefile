# Keep the npm and Cargo locks local to each component. All processes start
# from the repo root so existing model paths and data locations still work.
SHELL := /bin/bash
.PHONY: help web orchestrator worker build-web build-orchestrator build-worker test-worker remote-worker gateway test-remote

help:
	@echo 'Run ./setup.sh once, then use make orchestrator, make worker and make web in separate terminals.'
	@echo 'See ARCHITECTURE.md for runtime boundaries and the offline test.'
	@echo "For Cloudflare hosting, see infra/README.md and use make remote-worker on your Mac."

web:
	cd web && exec npm run dev -- --strictPort

orchestrator: build-orchestrator
	PJEVO_PROCESSOR_MODE=attached exec ./run.sh

worker: build-worker
	source ./env.sh && exec .runtime/env/bin/python -B workers/processor.py

build-web:
	cd web && npm run build

build-orchestrator:
	source ./env.sh && cargo build --locked --release --manifest-path server/Cargo.toml

build-worker:
	source ./env.sh && cargo build --locked --release --manifest-path separator/Cargo.toml

test-worker: build-worker
	source ./env.sh && cargo build --locked --manifest-path server/Cargo.toml && \
	    .runtime/env/bin/python -B workers/smoke.py

remote-worker: build-worker
	source ./env.sh && exec .runtime/env/bin/python -B -m workers.remote

gateway:
	source ./env.sh && exec .runtime/env/bin/python -B -m server.gateway

test-remote: build-worker
	source ./env.sh && cargo build --locked --manifest-path server/Cargo.toml && \
	    .runtime/env/bin/python -B -m unittest workers.test_remote && \
	    .runtime/env/bin/python -B workers/smoke.py --remote

.PHONY: cloud-build test-cloud

cloud-build: build-web
	cd infra/cloudflare && npm run check && npm run build

test-cloud: cloud-build
	cd infra/cloudflare && npm test && npm run deploy -- --dry-run
	image=$$(node -p "require('./infra/cloudflare/.cloudflare/output/v1/containers/pjevo-core/container.config.json').images.base.localReference") && \
	    docker run --rm --network none --platform linux/amd64 --entrypoint python "$$image" -B -m unittest infra.host.test_storage && \
	    docker run --rm --network none --platform linux/amd64 --entrypoint python "$$image" -B -m infra.host.test_image
