import { describe, expect, it } from "vitest";
import {
  CodeEvalDispatcherError,
  CodeEvalDispatcherErrorCodes,
  type DispatchInput,
} from "./codeEvalDispatcherTypes";
import {
  KubernetesCodeEvalDispatcher,
  buildKubernetesCodeEvalJob,
  buildKubernetesCodeEvalNames,
  buildKubernetesCodeEvalSecret,
  type KubernetesCodeEvalApi,
  type KubernetesCodeEvalDispatcherConfig,
  type KubernetesPodStatus,
} from "./kubernetesCodeEvalDispatcher";

const config = {
  namespace: "langfuse-code-evals",
  serviceAccountName: "code-eval-runner",
  imageByLanguage: {
    PYTHON: "example.com/code-eval-python:test",
    TYPESCRIPT: "example.com/code-eval-node:test",
  },
  timeoutMs: 10_000,
  ttlSecondsAfterFinished: 300,
  resources: {
    requests: { cpu: "50m", memory: "64Mi" },
    limits: { cpu: "500m", memory: "256Mi" },
  },
} satisfies KubernetesCodeEvalDispatcherConfig;

function makeInput(
  overrides: Partial<DispatchInput> = {},
): DispatchInput {
  return {
    scope: {
      organizationId: "org-id",
      projectId: "project-id",
      evaluatorId: "evaluator-id",
    },
    runtime: { language: "TYPESCRIPT" },
    execution: { jobExecutionId: "Job Execution 123" },
    code: { source: "function evaluate() { return { scores: [] } }" },
    payload: {
      observation: {
        input: "input",
        output: "output",
        metadata: null,
      },
    },
    ...overrides,
  };
}

class FakeKubernetesApi implements KubernetesCodeEvalApi {
  public readonly createdSecrets: unknown[] = [];
  public readonly createdJobs: unknown[] = [];
  public readonly deletedSecrets: string[] = [];
  public podStatuses: KubernetesPodStatus[] = [{ phase: "Succeeded" }];
  public logs = JSON.stringify({
    scores: [{ name: "passed", value: 1, dataType: "BOOLEAN" }],
  });

  async createSecret(_namespace: string, secret: unknown): Promise<void> {
    this.createdSecrets.push(secret);
  }

  async createJob(_namespace: string, job: unknown): Promise<void> {
    this.createdJobs.push(job);
  }

  async listPodsForJob(): Promise<KubernetesPodStatus[]> {
    return this.podStatuses;
  }

  async readPodLog(): Promise<string> {
    return this.logs;
  }

  async deleteSecret(_namespace: string, secretName: string): Promise<void> {
    this.deletedSecrets.push(secretName);
  }
}

describe("buildKubernetesCodeEvalJob", () => {
  it("builds a locked-down Job spec for TypeScript evaluators", () => {
    const input = makeInput();
    const names = buildKubernetesCodeEvalNames(input);
    const job = buildKubernetesCodeEvalJob({
      config,
      input,
      jobName: names.jobName,
      secretName: names.secretName,
    }) as any;

    const podSpec = job.spec.template.spec;
    const container = podSpec.containers[0];

    expect(job.metadata.name).toBe("lf-code-eval-job-execution-123");
    expect(job.spec.activeDeadlineSeconds).toBe(10);
    expect(job.spec.backoffLimit).toBe(0);
    expect(job.spec.ttlSecondsAfterFinished).toBe(300);
    expect(podSpec.serviceAccountName).toBe("code-eval-runner");
    expect(podSpec.automountServiceAccountToken).toBe(false);
    expect(podSpec.securityContext).toEqual({
      runAsNonRoot: true,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(container.image).toBe("example.com/code-eval-node:test");
    expect(container.resources).toEqual(config.resources);
    expect(container.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      readOnlyRootFilesystem: true,
    });
    expect(container.env).toEqual([
      {
        name: "LANGFUSE_CODE_EVAL_INPUT_PATH",
        value: "/var/run/langfuse-code-eval/dispatch-input.json",
      },
      { name: "LANGFUSE_CODE_EVAL_TIMEOUT_MS", value: "10000" },
    ]);
    expect(container.volumeMounts).toEqual([
      {
        name: "dispatch-input",
        mountPath: "/var/run/langfuse-code-eval",
        readOnly: true,
      },
    ]);
    expect(podSpec.volumes).toEqual([
      {
        name: "dispatch-input",
        secret: { secretName: names.secretName },
      },
    ]);
  });

  it("selects the Python runner image for Python evaluators", () => {
    const input = makeInput({ runtime: { language: "PYTHON" } });
    const names = buildKubernetesCodeEvalNames(input);
    const job = buildKubernetesCodeEvalJob({
      config,
      input,
      jobName: names.jobName,
      secretName: names.secretName,
    }) as any;

    expect(job.spec.template.spec.containers[0].image).toBe(
      "example.com/code-eval-python:test",
    );
  });
});

describe("buildKubernetesCodeEvalSecret", () => {
  it("base64 encodes the dispatch input payload", () => {
    const secret = buildKubernetesCodeEvalSecret({
      name: "payload-secret",
      jobName: "job-name",
      payload: "{\"ok\":true}",
    }) as any;

    expect(secret.metadata.name).toBe("payload-secret");
    expect(
      Buffer.from(secret.data["dispatch-input.json"], "base64").toString(
        "utf8",
      ),
    ).toBe("{\"ok\":true}");
  });
});

describe("KubernetesCodeEvalDispatcher", () => {
  it("creates Kubernetes objects, parses logs, and cleans up the payload Secret", async () => {
    const api = new FakeKubernetesApi();
    const input = makeInput();
    const result = await new KubernetesCodeEvalDispatcher({
      api,
      config,
    }).dispatch(input);

    const names = buildKubernetesCodeEvalNames(input);
    expect(result.scores).toEqual([
      { name: "passed", value: 1, dataType: "BOOLEAN" },
    ]);
    expect(api.createdSecrets).toHaveLength(1);
    expect(api.createdJobs).toHaveLength(1);
    expect(api.deletedSecrets).toEqual([names.secretName]);
  });

  it("maps failed runner error envelopes to dispatcher errors", async () => {
    const api = new FakeKubernetesApi();
    api.podStatuses = [{ phase: "Failed" }];
    api.logs = JSON.stringify({
      error: { code: "USER_CODE_ERROR", message: "bad evaluator" },
    });

    await expect(
      new KubernetesCodeEvalDispatcher({ api, config }).dispatch(makeInput()),
    ).rejects.toMatchObject({
      code: CodeEvalDispatcherErrorCodes.USER_CODE_ERROR,
      message: "bad evaluator",
    });
  });

  it("returns INVALID_RESULT for malformed runner output", async () => {
    const api = new FakeKubernetesApi();
    api.logs = "not-json";
    const dispatch = new KubernetesCodeEvalDispatcher({
      api,
      config,
    }).dispatch(makeInput());

    await expect(dispatch).rejects.toBeInstanceOf(CodeEvalDispatcherError);
    await expect(dispatch).rejects.toMatchObject({
      code: CodeEvalDispatcherErrorCodes.INVALID_RESULT,
      returnedResult: "not-json",
    });
  });
});
