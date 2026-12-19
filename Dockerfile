# syntax=docker/dockerfile:1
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

# Run the same integration suite as macOS, using the Linux release binary,
# with no outside network, no host mounts, and an unprivileged container user.
FROM frontend AS verify
COPY --from=builder /workspace/target/release/opendeck /usr/local/bin/opendeck
USER node
CMD ["node","tests/workspace.mjs","/usr/local/bin/opendeck"]

FROM debian:bookworm-slim AS runtime
COPY --from=builder /workspace/target/release/opendeck /usr/local/bin/opendeck
RUN useradd --create-home --shell /bin/bash deck
USER deck
WORKDIR /home/deck
ENTRYPOINT ["opendeck"]
CMD ["--help"]
