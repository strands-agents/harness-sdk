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
FROM python:3.12-slim

ENV HOST=0.0.0.0 \
    PORT=8000 \
    STRANDS_IMPLEMENTATION=harness \
    MODEL_PROVIDER=bedrock \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
RUN useradd --create-home workshop && chown -R workshop:workshop /app
USER workshop

EXPOSE 8000 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD python -c "import os, urllib.request; port = os.environ.get('PORT', '8000'); urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2)"

CMD ["python", "server.py"]
```

## Run and verify

```bash
docker build -t strands-support-python .
```

Build the image from the workshop directory and inspect its layers. Compare which layers are invalidated when dependency metadata changes versus when application source changes, and confirm that no credential files enter the build context.

**Checkpoint:** Docker builds a portable image with a non-root runtime entry point.

**Take it further:** Pin the base image by digest and generate a software bill of materials for the completed image.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/Dockerfile)
