import json
import os
import signal
import sys
from pathlib import Path


INPUT_PATH = os.environ.get(
    "LANGFUSE_CODE_EVAL_INPUT_PATH",
    "/var/run/langfuse-code-eval/dispatch-input.json",
)
TIMEOUT_SECONDS = max(
    1,
    int(int(os.environ.get("LANGFUSE_CODE_EVAL_TIMEOUT_MS", "10000")) / 1000),
)


def emit_error(code: str, message: str) -> None:
    print(json.dumps({"error": {"code": code, "message": message}}))


def timeout_handler(_signum, _frame):
    raise TimeoutError(f"Script execution timed out after {TIMEOUT_SECONDS}s")


def main() -> int:
    dispatch_input = json.loads(Path(INPUT_PATH).read_text())
    namespace = {"payload": dispatch_input["payload"]}

    try:
        exec(dispatch_input["code"]["source"], namespace)
    except Exception as exc:
        emit_error("INVALID_SOURCE", f"Failed to prepare evaluator source: {exc}")
        return 1

    evaluate = namespace.get("evaluate")
    if not callable(evaluate):
        emit_error("INVALID_SOURCE", "Evaluator source must define evaluate(ctx)")
        return 1

    signal.signal(signal.SIGALRM, timeout_handler)
    signal.alarm(TIMEOUT_SECONDS)
    try:
        result = evaluate(dispatch_input["payload"])
        signal.alarm(0)
        print(json.dumps(result))
        return 0
    except TimeoutError as exc:
        emit_error("TIMEOUT", str(exc))
        return 1
    except Exception as exc:
        emit_error("USER_CODE_ERROR", str(exc))
        return 1
    finally:
        signal.alarm(0)


if __name__ == "__main__":
    sys.exit(main())
