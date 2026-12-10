import json

from growth_analytics.cli import main


def test_structured_worker_output_and_sanitised_error(tmp_path):
    input_path = tmp_path / "request.json"
    output_path = tmp_path / "result.json"
    base = ["--input", str(input_path), "--output", str(output_path), "--artifacts", str(tmp_path)]
    input_path.write_text('{"fixture":"short"}')
    assert main(["model-audit", *base]) == 0
    assert json.loads(output_path.read_text())["status"] == "insufficient_history"
    input_path.write_text('{"type":"budget","budget":NaN,"never-log":"private-value"}')
    assert main(["scenario-simulate", *base]) == 2
    error = json.loads(output_path.read_text())
    assert error["code"] == "validation_error"
    assert error["retryable"] is False
    assert "private-value" not in output_path.read_text()
