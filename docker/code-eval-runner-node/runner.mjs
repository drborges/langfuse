import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import * as vm from "node:vm";

const inputPath =
  process.env.LANGFUSE_CODE_EVAL_INPUT_PATH ??
  "/var/run/langfuse-code-eval/dispatch-input.json";
const timeoutMs = Number(process.env.LANGFUSE_CODE_EVAL_TIMEOUT_MS ?? "10000");

function emitError(code, message) {
  console.log(JSON.stringify({ error: { code, message } }));
}

function formatError(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }

  return String(error);
}

async function run() {
  const input = JSON.parse(await readFile(inputPath, "utf8"));
  let source;

  try {
    source = stripTypeScriptTypes(input.code.source, { mode: "strip" });
  } catch (error) {
    emitError("INVALID_SOURCE", `Failed to strip TypeScript syntax: ${formatError(error)}`);
    process.exitCode = 1;
    return;
  }

  const context = vm.createContext({
    payload: input.payload,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    structuredClone,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
  });

  try {
    vm.runInContext(
      `${source}

if (typeof evaluate !== "function") {
  throw new Error("Evaluator source must define evaluate(ctx)");
}`,
      context,
      { timeout: timeoutMs },
    );
  } catch (error) {
    emitError("INVALID_SOURCE", `Failed to prepare evaluator source: ${formatError(error)}`);
    process.exitCode = 1;
    return;
  }

  try {
    const evaluatorResult = vm.runInContext("evaluate(payload)", context, {
      timeout: timeoutMs,
    });
    const result = await Promise.race([
      evaluatorResult,
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error(`Script execution timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    console.log(JSON.stringify(result));
  } catch (error) {
    const message = formatError(error);
    emitError(
      message.includes("timed out") ? "TIMEOUT" : "USER_CODE_ERROR",
      message,
    );
    process.exitCode = 1;
  }
}

run().catch((error) => {
  emitError("USER_CODE_ERROR", formatError(error));
  process.exitCode = 1;
});
