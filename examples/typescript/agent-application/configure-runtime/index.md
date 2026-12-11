The image can run anywhere, but each environment supplies a different host, port, model, storage path, and credential source. Turn those values into a validated runtime contract instead of reading environment variables throughout the application.

**In this lesson**

-   Typed runtime configuration
-   Secret injection and redaction
-   Fail-fast startup validation

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Load the service host, port, model identifier, and session directory into one validated configuration object. Reject invalid ports and missing required values at startup, keep provider credentials in the deployment environment, and avoid printing secret contents in diagnostics.

```typescript
import { pathToFileURL } from "node:url";

import { z } from "zod";

import {
  workshopImplementation,
  workshopModelSettings,
} from "./agent-factory.js";

const runtimeSchema = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8000),
  STRANDS_IMPLEMENTATION: z.enum(["harness", "sdk"]).default("harness"),
  MODEL_PROVIDER: z
    .enum(["bedrock", "anthropic", "openai", "openrouter", "ollama"])
    .default("bedrock"),
  MODEL_ID: z.string().min(1).optional(),
  MODEL_BASE_URL: z.string().url().optional(),
  SESSION_DIR: z.string().min(1).default(".workshop-sessions"),
  PERSIST_SESSIONS: z.enum(["0", "1"]).default("0"),
  SUPPORT_API_TOKEN: z.string().min(16).optional(),
});

export interface RuntimeConfig {
  host: string;
  port: number;
  implementation: "harness" | "sdk";
  modelProvider: "bedrock" | "anthropic" | "openai" | "openrouter" | "ollama";
  modelId: string;
  modelBaseUrl?: string;
  sessionDir: string;
  persistSessions: boolean;
  apiToken?: string;
}

export function loadRuntimeConfig(
  environment: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  const parsed = runtimeSchema.parse(environment);
  const model = workshopModelSettings(environment);
  return {
    host: parsed.HOST,
    port: parsed.PORT,
    implementation: workshopImplementation(environment),
    modelProvider: model.provider,
    modelId: model.modelId,
    ...(model.baseUrl ? { modelBaseUrl: model.baseUrl } : {}),
    sessionDir: parsed.SESSION_DIR,
    persistSessions: parsed.PERSIST_SESSIONS === "1",
    ...(parsed.SUPPORT_API_TOKEN ? { apiToken: parsed.SUPPORT_API_TOKEN } : {}),
  };
}

export function publicRuntimeConfig(config: RuntimeConfig): Record<string, unknown> {
  return {
    host: config.host,
    port: config.port,
    implementation: config.implementation,
    modelProvider: config.modelProvider,
    modelId: config.modelId,
    modelBaseUrl: config.modelBaseUrl,
    sessionDir: config.sessionDir,
    persistSessions: config.persistSessions,
    apiTokenConfigured: config.apiToken !== undefined,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  loadRuntimeConfig();
  console.log("Runtime configuration loaded successfully.");
}
```

## Run and verify

```bash
npm run lesson:12
```

Run the lesson with the default development settings, then supply an invalid port and inspect the startup error. Add a temporary secret value and confirm the diagnostic output reports only whether it is configured.

**Checkpoint:** The application accepts valid runtime settings, rejects invalid input, and does not expose secret values.

**Take it further:** Add an allowlisted environment name and reject configuration intended for a different deployment stage.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/12_configure_runtime.ts)
