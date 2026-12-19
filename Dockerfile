# syntax=docker/dockerfile:1
ARG RUNTIME_BASE=debian:bookworm-slim
FROM node:24-bookworm-slim AS frontend
WORKDIR /workspace/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm test && npm run build

FROM rust:1-bookworm AS builder
WORKDIR /workspace
COPY Cargo.lock Cargo.toml build.rs ./
COPY src ./src
COPY --from=frontend /workspace/web/dist ./web/dist
RUN cargo test --locked --all-targets && cargo build --locked --release

# Only the runtime changes between distributions. The Rust build stays on Debian.
FROM ${RUNTIME_BASE} AS system
COPY --from=builder /workspace/target/release/opendeck /usr/local/bin/opendeck
RUN useradd --create-home --shell /bin/bash deck
USER deck
WORKDIR /home/deck

# Bring the integration driver into the target distribution, without adding
# the compiler, frontend source tree or build dependencies to the runtime.
FROM system AS verify
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
COPY --from=frontend /workspace/web/node_modules/ws ./node_modules/ws
COPY --from=frontend /workspace/web/tests/workspace.mjs ./tests/workspace.mjs
CMD ["node","tests/workspace.mjs","/usr/local/bin/opendeck"]

FROM system AS runtime
ENTRYPOINT ["opendeck"]
CMD ["--help"]
