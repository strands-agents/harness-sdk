Run Strands Decider on an Amazon EKS Auto Mode cluster in your AWS account. The SDK’s [`deploy/eks/`](https://github.com/strands-labs/strands-decider/tree/db0a7bdf8276d13b48416b473cc22071a89635c6/deploy/eks) CDK stack creates the cluster with Graviton (arm64) CPU nodes, builds the image in CodeBuild, copies the model to S3 and runs stock `strands-decider serve`, with an autoscaler that adds pods and nodes under load. On the same cluster, an NVIDIA GPU node can run the published Strands Decider [Deep Learning Container](https://gallery.ecr.aws/deep-learning-containers/strands-decider) ([GPU](#gpu-the-strands-decider-dlc)).

-   **When to pick it:** you already run workloads on Kubernetes and want Decider on the same cluster, VPC, IAM and observability; or you want to serve on Graviton CPUs, which the [SageMaker](/docs/labs/strands-decider/deployment/sagemaker/index.md) stack does not support. For bursty traffic with nothing running in between, use [Lambda](/docs/labs/strands-decider/deployment/lambda/index.md).

## Deploy

Requires an AWS account, Node.js 22+, kubectl and the AWS CLI v2.

```bash
git clone https://github.com/strands-labs/strands-decider
cd strands-decider/deploy/eks
npm install
npx cdk bootstrap aws://<account>/<region>
```

Set `admin_principal` in `cdk.json` to the ARN of the IAM role or user you run `kubectl` as, so that every later deploy keeps it: a deploy without it removes that access. Then:

```bash
npx cdk deploy
```

This takes about 20 minutes, most of it creating the cluster. It finishes when the first pod is ready.

## Call it

```bash
aws eks update-kubeconfig --name strands-decider-2b-qwen3-5-v1-2610-eks --region <region>
kubectl -n strands-decider port-forward svc/strands-decider 8080   # in a second terminal
curl -s -X POST localhost:8080/v1/systemone -H 'content-type: application/json' \
  -d '{"state": "Help! My payouts have been failing for 3 days!",
       "questions": {"is_urgent": {"type": "noul", "instructions": "Does this convey urgency?"}}}'
```

```json
{"model":"strands-decider-2B-qwen3.5-v1-2610","answers":{"is_urgent":{"type":"noul","noul":0.8581}},"usage":{"input_tokens":86,"output_tokens":1},"latency_ms":380.88}
```

Inside the cluster, call `http://strands-decider.strands-decider.svc.cluster.local:8080`. For callers elsewhere in the VPC, set `internal_nlb` to `true`. The server has no authentication of its own, so the stack never makes it internet-facing.

On `m9g.4xlarge` (fp32, 16 threads), a request with two questions takes about 1.2 s. A new pod is ready in under a minute, including a new node.

## CDK context knobs

Set in `cdk.json`, or pass `-c key=value` to `cdk deploy`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `model` | `StrandsAgents/strands-decider-2B-qwen3.5-v1-2610` | A 2B v1 model; only the default is tested. It names the stack and the cluster. |
| `model_revision` | `main` | Pin to a release tag (`YYMMDD`) for reproducibility. |
| `instance_types` | `m9g.4xlarge` | Graviton types, each with at least 32 GiB of memory. `m8g.4xlarge` is more widely available. |
| `threads` | `16` | Torch threads per pod. |
| `min_replicas` / `max_replicas` | `1` / `4` | The autoscaler’s bounds. |
| `admin_principal` | empty | The IAM role or user ARN that gets `kubectl` access. Keep it in `cdk.json`. |
| `internal_nlb` | `false` | `true` adds an internal Network Load Balancer. |
| `serve_args` | `--max-batch 4` | More `serve` options. At the default `--max-batch` 32, the warm-up takes about 2 minutes on CPU instead of 5 s. |

## GPU: the Strands Decider DLC

The DLC is amd64 and CUDA only, so it runs on an NVIDIA node, not on the Graviton pool. Its entrypoint serves on port 8080 and reads the model from `DECIDER_CHECKPOINT`, in the layout the stack’s init container writes. This adds a GPU node pool (A10G, L4 or L40S, whichever the region has capacity for) and a deployment that reuse the stack’s service account and model copy:

```bash
export MODEL_S3_URI=$(kubectl -n strands-decider get deploy strands-decider \
  -o jsonpath='{.spec.template.spec.initContainers[0].env[?(@.name=="MODEL_S3_URI")].value}')
export STACK_REGION=$(kubectl -n strands-decider get deploy strands-decider \
  -o jsonpath='{.spec.template.spec.initContainers[0].env[?(@.name=="AWS_REGION")].value}')
```

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: strands-decider-gpu
spec:
  template:
    metadata:
      labels: {strands-decider/pool: gpu}
    spec:
      nodeClassRef: {group: eks.amazonaws.com, kind: NodeClass, name: default}
      requirements:
        # Several types, so a region short of one still has the others. Not every region offers all.
        - {key: node.kubernetes.io/instance-type, operator: In, values: ["g6.xlarge", "g5.xlarge", "g6e.xlarge", "g6.2xlarge", "g5.2xlarge"]}
        - {key: kubernetes.io/arch, operator: In, values: ["amd64"]}
        - {key: karpenter.sh/capacity-type, operator: In, values: ["on-demand"]}
      taints:
        - {key: nvidia.com/gpu, effect: NoSchedule}
  disruption: {consolidationPolicy: WhenEmpty, consolidateAfter: 2m}
  limits: {cpu: "8"}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: strands-decider-gpu
  namespace: strands-decider
spec:
  replicas: 1
  # The first start waits for a GPU node and a 6.7 GB image: longer than the default 10 minutes.
  progressDeadlineSeconds: 1800
  selector: {matchLabels: {app: strands-decider-gpu}}
  template:
    metadata:
      labels: {app: strands-decider-gpu}
    spec:
      serviceAccountName: strands-decider
      nodeSelector: {strands-decider/pool: gpu}
      tolerations:
        - {key: nvidia.com/gpu, operator: Exists, effect: NoSchedule}
      volumes:
        - {name: model, emptyDir: {sizeLimit: 12Gi}}
      initContainers:
        - name: fetch-model
          image: public.ecr.aws/aws-cli/aws-cli:2.38.2
          command: ["sh", "-c", "aws s3 cp --recursive --only-show-errors \"$MODEL_S3_URI\" /opt/ml/model"]
          env:
            - {name: MODEL_S3_URI, value: "${MODEL_S3_URI}"}
            - {name: AWS_REGION, value: "${STACK_REGION}"}
          volumeMounts: [{name: model, mountPath: /opt/ml/model}]
      containers:
        - name: decider
          image: public.ecr.aws/deep-learning-containers/strands-decider:serve-sagemaker-cuda-v1
          env:
            - {name: DECIDER_CHECKPOINT, value: /opt/ml/model/strands-decider-2B-qwen3.5-v1-2610}
          ports: [{name: http, containerPort: 8080}]
          resources:
            limits: {nvidia.com/gpu: 1}
          volumeMounts: [{name: model, mountPath: /opt/ml/model}]
          startupProbe: {httpGet: {path: /ping, port: http}, periodSeconds: 5, failureThreshold: 180}
          readinessProbe: {httpGet: {path: /ping, port: http}, periodSeconds: 5}
---
apiVersion: v1
kind: Service
metadata:
  name: strands-decider-gpu
  namespace: strands-decider
spec:
  selector: {app: strands-decider-gpu}
  ports: [{name: http, port: 8080, targetPort: http}]
```

Save it as `gpu.yaml`, then apply it (`envsubst` comes with gettext; on macOS, `brew install gettext`):

```bash
envsubst '${MODEL_S3_URI} ${STACK_REGION}' < gpu.yaml | kubectl apply -f -
```

Once a GPU node is up, the pod is ready in about 5 minutes (the image pull and an 80 s warm-up); then a request with two questions takes about 160 ms. The DLC runs as root. Auto Mode installs the NVIDIA driver and device plugin itself. The `-v1` tag points at the latest compatible DLC release, rebuilt with security patches; pin a full version such as `serve-sagemaker-cuda-v1.1.0` to choose one image.

If the pod stays `Pending` and `kubectl -n strands-decider get events` shows `InsufficientCapacityError`, the cluster’s Availability Zones have no free GPU instance of those types. Auto Mode keeps retrying; otherwise deploy the stack in another region.

## Delete it

```bash
kubectl delete -f gpu.yaml         # if you added the GPU node pool
npx cdk destroy                    # the default model
npx cdk destroy -c model=<Hub id>  # any other deployed model
```

Removes everything `cdk deploy` created except the CloudWatch log groups of the build and Lambda functions. It takes up to 45 minutes.

## See also

-   [`deploy/eks/README.md`](https://github.com/strands-labs/strands-decider/blob/db0a7bdf8276d13b48416b473cc22071a89635c6/deploy/eks/README.md): what the stack creates, debugging, and measurements.
-   [sample-decision-models-on-amazon-eks](https://github.com/aws-samples/sample-decision-models-on-amazon-eks): a fuller AWS sample with an agent that calls the decider, a GPU variant and load tests.