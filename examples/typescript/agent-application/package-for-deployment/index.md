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
FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run compile

FROM node:22-bookworm-slim AS runtime

ENV HOST=0.0.0.0
ENV PORT=8000
ENV NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist
COPY web ./web
RUN mkdir -p /app/.workshop-sessions \
  && chown -R node:node /app/.workshop-sessions

EXPOSE 8000 8080
USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8000') + '/health').then(async (response) => { const body = await response.json(); if (!response.ok || body.status !== 'ok') process.exit(1); }).catch(() => process.exit(1))"

CMD ["npm", "run", "start:prod"]
```

## Run and verify

```bash
docker build -t strands-support-typescript .
```

Build the image from the workshop directory and inspect its layers. Compare which layers are invalidated when dependency metadata changes versus when application source changes, and confirm that no credential files enter the build context.

**Checkpoint:** Docker builds a portable image with a non-root runtime entry point.

**Take it further:** Pin the base image by digest and generate a software bill of materials for the completed image.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/Dockerfile)
