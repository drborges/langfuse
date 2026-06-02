import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, fetch as undiciFetch } from "undici";
import type { RequestInit as UndiciRequestInit } from "undici";
import {
  assertDispatchInputWithinLimits,
  CodeEvalDispatcherError,
  CodeEvalDispatcherErrorCodes,
  parseDispatchResult,
  type CodeEvalDispatcher,
  type CodeEvalDispatcherErrorCode,
  type CodeEvalRuntimeLanguage,
  type DispatchInput,
  type DispatchResult,
} from "./codeEvalDispatcherTypes";

const KUBERNETES_PAYLOAD_MAX_BYTES = 900 * 1024;
const POLL_INTERVAL_MS = 500;

type KubernetesObject = Record<string, unknown>;

export type KubernetesCodeEvalDispatcherConfig = {
  namespace: string;
  serviceAccountName: string;
  imageByLanguage: Record<CodeEvalRuntimeLanguage, string>;
  timeoutMs: number;
  ttlSecondsAfterFinished: number;
  resources: {
    requests: { cpu: string; memory: string };
    limits: { cpu: string; memory: string };
  };
};

export type KubernetesPodStatus = {
  phase?: string;
  reason?: string;
  message?: string;
};

export interface KubernetesCodeEvalApi {
  createSecret(namespace: string, secret: KubernetesObject): Promise<void>;
  createJob(namespace: string, job: KubernetesObject): Promise<void>;
  listPodsForJob(
    namespace: string,
    jobName: string,
  ): Promise<KubernetesPodStatus[]>;
  readPodLog(namespace: string, jobName: string): Promise<string>;
  deleteSecret(namespace: string, secretName: string): Promise<void>;
}

export class KubernetesCodeEvalDispatcher implements CodeEvalDispatcher {
  public readonly name = "kubernetes";
  private readonly api: KubernetesCodeEvalApi;
  private readonly config: KubernetesCodeEvalDispatcherConfig;

  constructor(params?: {
    api?: KubernetesCodeEvalApi;
    config?: Partial<KubernetesCodeEvalDispatcherConfig>;
  }) {
    this.api = params?.api ?? new InClusterKubernetesCodeEvalApi();
    const defaultConfig = getDefaultKubernetesCodeEvalDispatcherConfig();

    this.config = {
      ...defaultConfig,
      ...params?.config,
      imageByLanguage: {
        ...defaultConfig.imageByLanguage,
        ...params?.config?.imageByLanguage,
      },
      resources: {
        requests: {
          ...defaultConfig.resources.requests,
          ...params?.config?.resources?.requests,
        },
        limits: {
          ...defaultConfig.resources.limits,
          ...params?.config?.resources?.limits,
        },
      },
    };
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const serializedPayload = assertDispatchInputWithinLimits(input);
    const payloadBytes = Buffer.byteLength(serializedPayload, "utf8");
    if (payloadBytes > KUBERNETES_PAYLOAD_MAX_BYTES) {
      throw new CodeEvalDispatcherError(
        `Code eval Kubernetes payload exceeds the ${KUBERNETES_PAYLOAD_MAX_BYTES} byte limit`,
        { code: CodeEvalDispatcherErrorCodes.PAYLOAD_TOO_LARGE },
      );
    }

    const names = buildKubernetesCodeEvalNames(input);
    const secret = buildKubernetesCodeEvalSecret({
      name: names.secretName,
      jobName: names.jobName,
      payload: serializedPayload,
    });
    const job = buildKubernetesCodeEvalJob({
      config: this.config,
      input,
      jobName: names.jobName,
      secretName: names.secretName,
    });

    try {
      await this.api.createSecret(this.config.namespace, secret);
      await this.api.createJob(this.config.namespace, job);
      const logs = await this.waitForJobLogs(names.jobName);
      return parseDispatchResult(parseRunnerLog(logs));
    } catch (error) {
      if (error instanceof CodeEvalDispatcherError) {
        throw error;
      }

      logKubernetesDispatcherWarning("Code eval Kubernetes dispatcher failed", {
        jobName: names.jobName,
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
      throw new CodeEvalDispatcherError(
        `Failed to dispatch code eval Kubernetes Job ${names.jobName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          code: CodeEvalDispatcherErrorCodes.KUBERNETES_INVOCATION_ERROR,
          retryable: true,
          cause: error,
        },
      );
    } finally {
      await this.cleanupSecretSafely(names.secretName);
    }
  }

  private async waitForJobLogs(jobName: string): Promise<string> {
    const deadline = Date.now() + this.config.timeoutMs;

    while (Date.now() < deadline) {
      const pods = await this.api.listPodsForJob(
        this.config.namespace,
        jobName,
      );
      const failedPod = pods.find((pod) => pod.phase === "Failed");
      if (failedPod) {
        const logs = await this.api.readPodLog(this.config.namespace, jobName);
        throw classifyFailedRunner({
          message: failedPod.message ?? failedPod.reason ?? logs,
          logs,
        });
      }

      if (pods.some((pod) => pod.phase === "Succeeded")) {
        return await this.api.readPodLog(this.config.namespace, jobName);
      }

      await sleep(POLL_INTERVAL_MS);
    }

    throw new CodeEvalDispatcherError(
      `Code eval Kubernetes Job ${jobName} timed out after ${this.config.timeoutMs}ms`,
      { code: CodeEvalDispatcherErrorCodes.TIMEOUT, retryable: true },
    );
  }

  private async cleanupSecretSafely(secretName: string): Promise<void> {
    try {
      await this.api.deleteSecret(this.config.namespace, secretName);
    } catch (error) {
      logKubernetesDispatcherWarning(
        "Failed to clean up code eval Kubernetes payload Secret",
        {
          secretName,
          error: error instanceof Error ? error.message : String(error),
        },
      ).catch(() => undefined);
    }
  }
}

export function getDefaultKubernetesCodeEvalDispatcherConfig(): KubernetesCodeEvalDispatcherConfig {
  return {
    namespace:
      process.env.LANGFUSE_CODE_EVAL_KUBERNETES_NAMESPACE ??
      "langfuse-code-evals",
    serviceAccountName:
      process.env.LANGFUSE_CODE_EVAL_KUBERNETES_SERVICE_ACCOUNT ??
      "langfuse-code-eval-runner",
    imageByLanguage: {
      PYTHON:
        process.env.LANGFUSE_CODE_EVAL_KUBERNETES_PYTHON_IMAGE ??
        "ghcr.io/langfuse/code-eval-runner-python:latest",
      TYPESCRIPT:
        process.env.LANGFUSE_CODE_EVAL_KUBERNETES_NODE_IMAGE ??
        "ghcr.io/langfuse/code-eval-runner-node:latest",
    },
    timeoutMs: parsePositiveInteger(
      process.env.LANGFUSE_CODE_EVAL_KUBERNETES_TIMEOUT_MS,
      10_000,
    ),
    ttlSecondsAfterFinished: parsePositiveInteger(
      process.env.LANGFUSE_CODE_EVAL_KUBERNETES_TTL_SECONDS,
      300,
    ),
    resources: {
      requests: {
        cpu: process.env.LANGFUSE_CODE_EVAL_KUBERNETES_CPU_REQUEST ?? "50m",
        memory:
          process.env.LANGFUSE_CODE_EVAL_KUBERNETES_MEMORY_REQUEST ?? "64Mi",
      },
      limits: {
        cpu: process.env.LANGFUSE_CODE_EVAL_KUBERNETES_CPU_LIMIT ?? "500m",
        memory:
          process.env.LANGFUSE_CODE_EVAL_KUBERNETES_MEMORY_LIMIT ?? "256Mi",
      },
    },
  };
}

export function buildKubernetesCodeEvalNames(input: DispatchInput): {
  jobName: string;
  secretName: string;
} {
  const suffix = sanitizeKubernetesName(input.execution.jobExecutionId).slice(
    0,
    32,
  );
  const jobName = truncateKubernetesName(`lf-code-eval-${suffix}`);
  return {
    jobName,
    secretName: truncateKubernetesName(`${jobName}-payload`),
  };
}

export function buildKubernetesCodeEvalSecret(params: {
  name: string;
  jobName: string;
  payload: string;
}): KubernetesObject {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: params.name,
      labels: buildKubernetesCodeEvalLabels(params.jobName),
    },
    type: "Opaque",
    data: {
      "dispatch-input.json": Buffer.from(params.payload).toString("base64"),
    },
  };
}

export function buildKubernetesCodeEvalJob(params: {
  config: KubernetesCodeEvalDispatcherConfig;
  input: DispatchInput;
  jobName: string;
  secretName: string;
}): KubernetesObject {
  const image = params.config.imageByLanguage[params.input.runtime.language];
  if (!image) {
    throw new CodeEvalDispatcherError(
      `Kubernetes code eval dispatcher does not support ${params.input.runtime.language}`,
      { code: CodeEvalDispatcherErrorCodes.UNSUPPORTED_RUNTIME },
    );
  }

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: params.jobName,
      labels: buildKubernetesCodeEvalLabels(params.jobName),
    },
    spec: {
      activeDeadlineSeconds: Math.ceil(params.config.timeoutMs / 1000),
      backoffLimit: 0,
      ttlSecondsAfterFinished: params.config.ttlSecondsAfterFinished,
      template: {
        metadata: {
          labels: buildKubernetesCodeEvalLabels(params.jobName),
        },
        spec: {
          automountServiceAccountToken: false,
          restartPolicy: "Never",
          serviceAccountName: params.config.serviceAccountName,
          securityContext: {
            runAsNonRoot: true,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "runner",
              image,
              imagePullPolicy: "IfNotPresent",
              env: [
                {
                  name: "LANGFUSE_CODE_EVAL_INPUT_PATH",
                  value: "/var/run/langfuse-code-eval/dispatch-input.json",
                },
                {
                  name: "LANGFUSE_CODE_EVAL_TIMEOUT_MS",
                  value: String(params.config.timeoutMs),
                },
              ],
              resources: params.config.resources,
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
                readOnlyRootFilesystem: true,
              },
              volumeMounts: [
                {
                  name: "dispatch-input",
                  mountPath: "/var/run/langfuse-code-eval",
                  readOnly: true,
                },
              ],
            },
          ],
          volumes: [
            {
              name: "dispatch-input",
              secret: { secretName: params.secretName },
            },
          ],
        },
      },
    },
  };
}

function buildKubernetesCodeEvalLabels(
  jobName: string,
): Record<string, string> {
  return {
    "app.kubernetes.io/name": "langfuse-code-eval",
    "app.kubernetes.io/component": "code-eval-runner",
    "langfuse.com/code-eval-job": jobName,
  };
}

function parseRunnerLog(logs: string): unknown {
  const line = logs
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .at(-1);

  if (!line) {
    throw new CodeEvalDispatcherError(
      "Code eval Kubernetes runner returned no output",
      { code: CodeEvalDispatcherErrorCodes.INVALID_RESULT },
    );
  }

  try {
    return JSON.parse(line);
  } catch (error) {
    throw new CodeEvalDispatcherError(
      `Code eval Kubernetes runner returned non-JSON output: ${line}`,
      {
        code: CodeEvalDispatcherErrorCodes.INVALID_RESULT,
        cause: error,
        returnedResult: line,
      },
    );
  }
}

function classifyFailedRunner(params: {
  message: string;
  logs: string;
}): CodeEvalDispatcherError {
  const parsed = parseJsonMaybe(params.logs);
  const error = parseRunnerError(parsed);
  if (error) {
    return new CodeEvalDispatcherError(error.message, {
      code: error.code,
      retryable: error.code === CodeEvalDispatcherErrorCodes.TIMEOUT,
      returnedResult: parsed,
    });
  }

  return new CodeEvalDispatcherError(
    `Code eval Kubernetes runner failed: ${params.message}`,
    {
      code: CodeEvalDispatcherErrorCodes.USER_CODE_ERROR,
      returnedResult: params.logs,
    },
  );
}

function parseJsonMaybe(value: string): unknown {
  const line = value
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return null;

  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function parseRunnerError(
  value: unknown,
): { code: CodeEvalDispatcherErrorCode; message: string } | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = isRecord(value.error) ? value.error : value;
  if (
    typeof candidate.code !== "string" ||
    typeof candidate.message !== "string" ||
    !(candidate.code in CodeEvalDispatcherErrorCodes)
  ) {
    return undefined;
  }

  return {
    code: candidate.code as CodeEvalDispatcherErrorCode,
    message: candidate.message,
  };
}

function sanitizeKubernetesName(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || "job";
}

function truncateKubernetesName(value: string): string {
  return value.slice(0, 63).replace(/-+$/g, "");
}

function parsePositiveInteger(
  value: string | undefined,
  defaultValue: number,
): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function logKubernetesDispatcherWarning(
  message: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    const { logger } = await import("../logger.js");
    logger.warn(message, metadata);
  } catch {
    console.warn(message, metadata);
  }
}

class InClusterKubernetesCodeEvalApi implements KubernetesCodeEvalApi {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly dispatcher: Agent;

  constructor() {
    const host = process.env.KUBERNETES_SERVICE_HOST;
    const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
    if (!host) {
      throw new CodeEvalDispatcherError("KUBERNETES_SERVICE_HOST is not set", {
        code: CodeEvalDispatcherErrorCodes.KUBERNETES_CONFIGURATION_ERROR,
      });
    }

    this.baseUrl = `https://${host}:${port}`;
    this.token = readFileSync(
      "/var/run/secrets/kubernetes.io/serviceaccount/token",
      "utf8",
    );
    this.dispatcher = new Agent({
      connect: {
        ca: readFileSync(
          "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
          "utf8",
        ),
      },
    });
  }

  async createSecret(
    namespace: string,
    secret: KubernetesObject,
  ): Promise<void> {
    await this.request(`/api/v1/namespaces/${namespace}/secrets`, {
      method: "POST",
      body: JSON.stringify(secret),
    });
  }

  async createJob(namespace: string, job: KubernetesObject): Promise<void> {
    await this.request(`/apis/batch/v1/namespaces/${namespace}/jobs`, {
      method: "POST",
      body: JSON.stringify(job),
    });
  }

  async listPodsForJob(
    namespace: string,
    jobName: string,
  ): Promise<KubernetesPodStatus[]> {
    const selector = encodeURIComponent(`job-name=${jobName}`);
    const response = await this.request(
      `/api/v1/namespaces/${namespace}/pods?labelSelector=${selector}`,
    );
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload) || !Array.isArray(payload.items)) return [];

    return payload.items
      .filter(isRecord)
      .map((pod) => (isRecord(pod.status) ? pod.status : {}));
  }

  async readPodLog(namespace: string, jobName: string): Promise<string> {
    const selector = encodeURIComponent(`job-name=${jobName}`);
    const podsResponse = await this.request(
      `/api/v1/namespaces/${namespace}/pods?labelSelector=${selector}`,
    );
    const pods = (await podsResponse.json()) as unknown;
    const firstPod =
      isRecord(pods) && Array.isArray(pods.items)
        ? pods.items.find(isRecord)
        : undefined;
    const podName =
      isRecord(firstPod?.metadata) && typeof firstPod.metadata.name === "string"
        ? firstPod.metadata.name
        : undefined;

    if (!podName) return "";

    const logsResponse = await this.request(
      `/api/v1/namespaces/${namespace}/pods/${podName}/log`,
    );
    return await logsResponse.text();
  }

  async deleteSecret(namespace: string, secretName: string): Promise<void> {
    await this.request(
      `/api/v1/namespaces/${namespace}/secrets/${secretName}`,
      {
        method: "DELETE",
      },
    );
  }

  private async request(path: string, init?: UndiciRequestInit) {
    const response = await undiciFetch(`${this.baseUrl}${path}`, {
      ...init,
      dispatcher: this.dispatcher,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new CodeEvalDispatcherError(
        `Kubernetes API request failed with ${response.status}: ${await response.text()}`,
        {
          code:
            response.status === 401 || response.status === 403
              ? CodeEvalDispatcherErrorCodes.KUBERNETES_CONFIGURATION_ERROR
              : CodeEvalDispatcherErrorCodes.KUBERNETES_INVOCATION_ERROR,
          retryable: response.status >= 500,
        },
      );
    }

    return response;
  }
}
