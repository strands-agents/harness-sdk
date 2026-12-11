Riley’s support flow works on a developer machine, but a deployment platform needs one repeatable artifact. Package the application so the same image moves through local testing and each deployment environment.

**In this lesson**

-   Layered Docker builds
-   Declared application dependencies
-   Non-root runtime processes

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Build a language-specific Docker image from the workshop’s dependency metadata, copy only the files the service needs, and run the application as an unprivileged user. The image exposes the service port while leaving credentials and environment-specific values outside the image.

```dockerfile
FROM rust:1.96-bookworm AS builder

WORKDIR /workshop
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY examples ./examples
RUN cargo build --locked --release --features bedrock,anthropic,openai --example persist_conversations

FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 strands

WORKDIR /app
COPY --from=builder /workshop/target/release/examples/persist_conversations /usr/local/bin/strands-support
COPY web ./web

ENV HOST=0.0.0.0 \
    PORT=8000 \
    WEB_DIR=/app/web \
    SESSION_DIR=/app/data/sessions

RUN mkdir -p /app/data \
    && chown -R strands:strands /app

USER strands
EXPOSE 8000 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD curl --fail --silent "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/strands-support"]
```

## Run and verify

```bash
docker build -t strands-support-rust .
```

Build the image from the workshop directory and inspect its layers. Compare which layers are invalidated when dependency metadata changes versus when application source changes, and confirm that no credential files enter the build context.

**Checkpoint:** Docker builds a portable image with a non-root runtime entry point.

**Take it further:** Pin the base image by digest and generate a software bill of materials for the completed image.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/Dockerfile)
