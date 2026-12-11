Strands Decider ships with a small HTTP server so your applications can keep one model loaded and ask it many questions over the network. The server runs the same engine as the CLI, so the answers match `strands-decider ask`.

## Install and serve

```bash
pip install strands-decider
strands-decider serve StrandsAgents/strands-decider-E2B-gemma4-v1-2610 --port 8000
```

On first start the engine downloads the checkpoint and warms every request shape so later requests do not pay a one-time compile cost.

## HTTP API

The server exposes three endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/systemone` | Ask one or more questions about a shared state. |
| `GET` | `/health` | Liveness, plus device and vision flags. |
| `GET` | `/ping` | Readiness without touching the engine. |

A request picks a question type for each question. The server encodes the shared state once and evaluates every question against that encoding:

```bash
curl -s localhost:8000/v1/systemone -H 'content-type: application/json' -d '{
  "state": "Refund request from customer in EU for a damaged item.",
  "questions": {
    "queue":  {"type": "choice", "instructions": "Which queue handles this?",
               "criteria": {"refunds": "refund request", "returns": "return request",
                            "complaints": "complaint", "general": "other"}},
    "urgent": {"type": "noul",   "instructions": "Is this time-sensitive?"},
    "sev":    {"type": "score",  "instructions": "How severe is the complaint?",
               "criteria": ["minor", "moderate", "major"]}
  }
}'
```

The response names the selected option for each `choice`, the probability for each `noul`, and the expected level with its distribution for each `score`. Every answer includes a calibrated confidence.

## Devices

The server picks a device automatically — `cuda`, then `mps`, then `cpu`. Pass `--device` to override. On Apple silicon, `--device mlx` runs the torso on Metal through mlx-lm.

| Flag | Install | Target |
| --- | --- | --- |
| `--device cuda` | `pip install "strands-decider[cuda]"` | NVIDIA GPU on Linux or WSL2. |
| `--device mps` | `pip install strands-decider` | Apple silicon GPU. |
| `--device mlx` | `pip install "strands-decider[mlx]"` | Apple silicon GPU through mlx-lm. |
| `--device cpu` | `pip install strands-decider` | CPU-only hosts. |

## Flags worth knowing

-   `--vision` loads the vision tower on the v1 Qwen3.5 checkpoint so requests may carry base64 `images`. v2 Gemma 4 models accept images without this flag. See [designs/images](https://github.com/strands-labs/strands-decider/blob/db0a7bdf8276d13b48416b473cc22071a89635c6/designs/images.md).
-   `--max-concurrency N` caps in-flight requests. With v1 batching it bounds how many requests can wait for or use the micro-batcher; v2 checkpoints bound concurrent backend calls and return 503 after `--queue-timeout`.
-   `--max-batch N` sets both the per-request question budget and the v1 cross-request row budget.
-   `--batching` and `--no-batching` control v1 cross-request batching. It is on by default for v1 CUDA checkpoints and off for other devices and v2.
-   `--batch-wait-ms N` lets a v1 request wait up to N milliseconds for other queued requests. The default, 0, takes only requests already queued.
-   `--no-batch-tune` skips the v1 CUDA startup profiling run.
-   `--device-map auto` splits a model across multiple GPUs when one is not enough.
-   `--quantization 4bit` or `8bit` loads a v2 model’s linear layers in 4 or 8 bits with bitsandbytes, on `--device cuda` (`pip install "strands-decider[quantization]"`). The weights take about a third or a half of the bfloat16 memory, and the probabilities change a little. It saves memory, not time: a request takes about 1.2 times as long as in bfloat16 in 4 bits, and about 2.2 times in 8 bits. Measurements are in [issue 172](https://github.com/strands-labs/strands-decider/issues/172).

## Shared-prefix cache

Asking several questions about the same state is nearly free because the server encodes the state once and reuses the hidden representation for every question in the request. For low-latency decisions, pack related questions into a single POST rather than opening several.

## Cross-request batching

On CUDA, v1 text checkpoints batch rows from concurrent requests into shared, right-padded forwards. One worker owns the device. Each forward stays within `--max-batch` rows and `--max-batch-tokens` padded tokens, or 16,384 tokens when the token cap is unset. Requests with several questions still use the shared-prefix path alone.

At startup, v1 CUDA serving profiles 1, 2, 4, and larger row counts at 256, 1,024, and 4,096 tokens. It stops when a forward runs out of memory and keeps the fastest row count for each width. `--no-batch-tune` skips the profiling run. `/health` reports the budgets, tuned caps, cycles, requests, and largest number of requests in one cycle.

On one L40S, the v1 `strands-decider-2B-qwen3.5-v1-2610` checkpoint with 32 requests in flight served 49.1 decisions/s at 256 tokens, versus 6.4 without batching. It served 7.77 versus 3.03 at 1,024 tokens and 3.20 versus 1.07 at 4,096 tokens. Tuned and unbatched serving selected the same answer on 99.58% of 1,895 decision prompts; the differences were near ties. Batching can reduce throughput when one request already fills the GPU, so use `--no-batching` for that workload.

The v2 `DecisionEngine` keeps its existing bounded-concurrency path and does not use this v1 row batcher. Passing `--batching`, `--batch-tune`, or a nonzero `--batch-wait-ms` for a v2 checkpoint fails before the listener starts instead of silently ignoring the setting.

## Deeper reading

-   [designs/inference](https://github.com/strands-labs/strands-decider/blob/db0a7bdf8276d13b48416b473cc22071a89635c6/designs/inference.md) — full operator reference, calibration notes, and Mac/MLX kernel details.
-   [Deployment](/docs/labs/strands-decider/deployment/local/index.md) — local, SageMaker, Lambda, and other hosting targets.