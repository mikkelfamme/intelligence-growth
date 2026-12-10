from pathlib import Path
import shutil

import pytest

from growth_analytics.common import AnalysisError
from growth_analytics.model import model_fit, read_artifact
from growth_analytics.scenarios import run_scenario


@pytest.mark.meridian
def test_real_meridian_fit_saved_artifact_and_paired_future_scenarios(tmp_path: Path):
    payload = {
        "fixture": "national", "fixtureWeeks": 24, "policy": {"nationalWeeks": 24},
        "profile": "smoke", "artifactId": "af4cfecc-c092-4b6a-b107-aa943169af51",
    }
    result = model_fit(payload, tmp_path)
    assert result["status"] in ("diagnostics_failed", "review_required")
    assert result["evidenceMode"] == "synthetic"
    assert result["provenance"]["engineVersion"] == "1.4.0"
    assert result["diagnostics"]["chains"] == 2
    assert result["diagnostics"]["drawsPerChain"] == 32
    assert result["diagnostics"]["holdout"]["n"] >= 2
    assert len(result["diagnostics"]["residuals"]) == 24
    artifact, manifest, restored = read_artifact(tmp_path, payload["artifactId"])
    assert manifest["inputChecksum"] == result["inputChecksum"]
    assert (artifact / "posterior.nc").stat().st_size > 10_000
    assert [r["id"] for r in restored["channelResults"]] == result["channels"]
    assert all(channel["incrementalOutcome"]["estimate"] is not None for channel in result["channelResults"])

    original = {
        "type": "model", "modelArtifact": payload["artifactId"], "budget": "130000",
        "allowDiagnostic": True, "modelInputChecksum": result["inputChecksum"],
        "baselineSnapshot": result["snapshotId"], "horizonWeeks": 4,
        "channels": [{"id": key, "baseline": total, "spend": total} for key, total in zip(result["channels"], [40000, 30000, 30000, 30000])],
    }
    baseline = run_scenario(original, tmp_path)
    assert baseline["deltaOutcome"] == {"estimate": 0, "lower": 0, "upper": 0, "level": .9}
    assert baseline["posteriorDraws"] == 64
    assert baseline["recommendationEligible"] is False
    assert baseline["diagnosticOnly"] is True
    with pytest.raises(AnalysisError, match="træningsgrundlag"):
        run_scenario({**original, "modelInputChecksum": "old-snapshot"}, tmp_path)
    with pytest.raises(AnalysisError, match="beståede"):
        run_scenario({**original, "allowDiagnostic": False}, tmp_path)

    adjusted = {**original, "channels": [
        {"id": key, "baseline": old, "spend": new}
        for key, old, new in zip(result["channels"], [40000, 30000, 30000, 30000], [120000, 8000, 1000, 1000])
    ]}
    actual = run_scenario(adjusted, tmp_path)
    assert actual["deltaOutcome"]["estimate"] != 0
    assert actual["deltaOutcome"]["lower"] <= actual["deltaOutcome"]["estimate"] <= actual["deltaOutcome"]["upper"]
    assert actual["extrapolation"]
    assert actual["modelInputChecksum"] == original["modelInputChecksum"]

    alternative = tmp_path / "restored-artifacts"
    shutil.copytree(artifact, alternative / payload["artifactId"])
    assert read_artifact(alternative, payload["artifactId"])[2] == restored
    assert model_fit(payload, tmp_path) == restored
    (alternative / payload["artifactId"] / "data.json").write_text("{}")
    with pytest.raises(AnalysisError, match="ændret"):
        read_artifact(alternative, payload["artifactId"])
