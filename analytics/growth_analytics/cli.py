from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

from .common import AnalysisError, canonical_json


OPERATIONS = (
    "experiment-design",
    "experiment-analyse",
    "model-audit",
    "model-fit",
    "model-inspect",
    "scenario-simulate",
    "scenario-optimise",
)
MAX_INPUT_BYTES = 50 * 1024**2


def _configure() -> None:
    for key in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "TF_NUM_INTRAOP_THREADS", "TF_NUM_INTEROP_THREADS"):
        os.environ[key] = os.environ.get("GROWTH_ANALYTICS_THREADS", "2")
    os.environ.setdefault("CUDA_VISIBLE_DEVICES", "-1")
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")


def _operation(operation: str, payload: dict, artifacts: Path) -> dict:
    if operation.startswith("experiment-"):
        from . import experiments
        return experiments.design(payload) if operation == "experiment-design" else experiments.analyse(payload)
    if operation.startswith("model-"):
        from .model import model_audit, model_fit, read_artifact
        if operation == "model-inspect":
            _, _, result = read_artifact(artifacts, payload.get("modelArtifact"))
            if result.get("evidenceMode") == "synthetic" and os.environ.get("APP_MODE") == "production":
                raise AnalysisError("Syntetiske modeldata tilhører et særskilt datamiljø.", "missing_scope")
            return result
        return model_audit(payload) if operation == "model-audit" else model_fit(payload, artifacts)
    from .scenarios import run_scenario
    return run_scenario(payload, artifacts, optimise=operation == "scenario-optimise")


def _read(path: Path) -> dict:
    if path.stat().st_size > MAX_INPUT_BYTES:
        raise AnalysisError("Analyseinput overskrider grænsen på 50 MiB.")
    with path.open("rb") as stream:
        try:
            result = json.load(stream, parse_constant=_invalid_number)
        except (ValueError, UnicodeDecodeError, RecursionError):
            raise AnalysisError("Input skal være gyldig JSON uden NaN, Infinity eller ugyldig Unicode.") from None
    if not isinstance(result, dict):
        raise AnalysisError("Analyseinput skal være et JSON-objekt.")
    return result


def _invalid_number(_):
    raise ValueError("invalid number")


def _write(path: Path, payload: dict) -> None:
    output = canonical_json(payload) + b"\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=".analysis-", delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(output)
        temporary.replace(path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Afgrænsede analyseoperationer i Intelligence & Growth.")
    parser.add_argument("operation", choices=OPERATIONS)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--artifacts", type=Path, required=True)
    args = parser.parse_args(argv)
    _configure()
    try:
        result = _operation(args.operation, _read(args.input), args.artifacts)
        _write(args.output, result)
        return 0
    except AnalysisError as error:
        _write(args.output, {"code": error.code, "message": str(error), "retryable": False})
        return 2
    except (OSError, TypeError, ValueError, ArithmeticError, KeyError) as error:
        print(f"Analysejob fejlede ({type(error).__name__}).", file=sys.stderr)
        _write(args.output, {"code": "analysis_failed", "message": "Analysejobbet fejlede. Kontroller input, afhængigheder og jobmiljø.", "retryable": False})
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
