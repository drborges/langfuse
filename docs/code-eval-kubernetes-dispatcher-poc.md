# Kubernetes Code Eval Dispatcher POC

This branch explores a first-class Kubernetes dispatcher for self-hosted
Langfuse code evaluators.

Goals:

- keep evaluator source execution out of the Langfuse worker process
- avoid `insecure-local` outside development and tests
- support Python and TypeScript evaluators through isolated Kubernetes Jobs
- keep the implementation shaped for an upstream Langfuse contribution

The POC intentionally does not configure a remote fork or push target.

## Configuration

Set the dispatcher on self-hosted Langfuse worker/web deployments:

```bash
LANGFUSE_CODE_EVAL_DISPATCHER=kubernetes
LANGFUSE_CODE_EVAL_KUBERNETES_NAMESPACE=langfuse-code-evals
LANGFUSE_CODE_EVAL_KUBERNETES_SERVICE_ACCOUNT=langfuse-code-eval-runner
LANGFUSE_CODE_EVAL_KUBERNETES_NODE_IMAGE=ghcr.io/langfuse/code-eval-runner-node:latest
LANGFUSE_CODE_EVAL_KUBERNETES_PYTHON_IMAGE=ghcr.io/langfuse/code-eval-runner-python:latest
LANGFUSE_CODE_EVAL_KUBERNETES_TIMEOUT_MS=10000
LANGFUSE_CODE_EVAL_KUBERNETES_TTL_SECONDS=300
LANGFUSE_CODE_EVAL_KUBERNETES_CPU_REQUEST=50m
LANGFUSE_CODE_EVAL_KUBERNETES_CPU_LIMIT=500m
LANGFUSE_CODE_EVAL_KUBERNETES_MEMORY_REQUEST=64Mi
LANGFUSE_CODE_EVAL_KUBERNETES_MEMORY_LIMIT=256Mi
```

Do not use `LANGFUSE_CODE_EVAL_DISPATCHER=insecure-local` in staging or
production. That dispatcher executes evaluator source in the Langfuse worker
process and is intended only for trusted local development and tests.

## Kubernetes Permissions

The Langfuse worker service account needs narrow permissions in the evaluator
namespace:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: langfuse-code-eval-dispatcher
  namespace: langfuse-code-evals
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create", "delete"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["create"]
```

The runner service account should not have Kubernetes API permissions. Runner
pods are created with `automountServiceAccountToken: false`, a read-only root
filesystem, dropped Linux capabilities, no privilege escalation, resource
limits, `activeDeadlineSeconds`, and `ttlSecondsAfterFinished`.

Add a default-deny NetworkPolicy for runner pods and open egress only if a
future evaluator use case explicitly requires it.

## Runner Images

Build and publish the POC runner images:

```bash
docker build -t ghcr.io/langfuse/code-eval-runner-node:latest docker/code-eval-runner-node
docker build -t ghcr.io/langfuse/code-eval-runner-python:latest docker/code-eval-runner-python
```

For a local kind cluster, load them directly:

```bash
kind load docker-image ghcr.io/langfuse/code-eval-runner-node:latest
kind load docker-image ghcr.io/langfuse/code-eval-runner-python:latest
```

## Local POC Flow

1. Run Langfuse from this branch with `LANGFUSE_CODE_EVAL_DISPATCHER=kubernetes`.
2. Create the evaluator namespace, dispatcher Role/RoleBinding, runner service
   account, and default-deny NetworkPolicy.
3. Build or load the runner images into the cluster.
4. Create a TypeScript or Python code evaluator in the Langfuse UI.
5. Run a test evaluation that returns a simple score, for example:

```ts
function evaluate(ctx) {
  return {
    scores: [{ name: "has_output", value: Boolean(ctx.observation.output), dataType: "BOOLEAN" }],
  };
}
```

The expected result is a completed Kubernetes Job, a cleaned-up payload Secret,
and a score attached to the selected observation in Langfuse.
