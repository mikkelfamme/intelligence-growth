from decimal import Decimal

import pytest

from growth_analytics.common import AnalysisError
from growth_analytics.scenarios import run_scenario


def test_N22_infeasible_total_of_minimums(tmp_path):
    result = run_scenario({
        "type": "budget", "budget": "100",
        "channels": [{"id": "a", "baseline": 80, "min": 80}, {"id": "b", "baseline": 50, "min": 50}],
    }, tmp_path, optimise=True)
    assert result["status"] == "infeasible"
    assert result["allocation"] is None


def test_constrained_piecewise_optimizer_uses_real_returns_and_week_weights(tmp_path):
    result = run_scenario({
        "type": "assumptions", "budget": "100", "horizonWeeks": 3, "weekWeights": [1, 2, 0],
        "channels": [
            {"id": "a", "baseline": 40, "locked": True, "unitPrice": 2, "returnPerUnit": 4},
            {"id": "b", "baseline": 30, "maxChange": 20, "binding": 12, "unitPrice": 10, "returnPerUnit": 7},
            {"id": "c", "baseline": 30, "unitPrice": 5, "returnPerUnit": 15, "min": 20},
        ],
    }, tmp_path, optimise=True)
    assert result["algorithm"] == "piecewise_milp_optimal"
    assert [row["spend"] for row in result["allocation"]] == ["40", "12", "48"]
    assert Decimal(result["estimatedOutcome"]) == Decimal("232.40")
    for row in result["allocation"]:
        assert sum(map(Decimal, row["weeklySpend"])) == Decimal(row["spend"])
        assert Decimal(row["weeklySpend"][-1]) == 0


def test_explicit_changes_are_checked_against_boundaries_and_total(tmp_path):
    values = {
        "type": "budget", "budget": "80.30",
        "channels": [
            {"id": "a", "baseline": "40", "maxChangePct": ".10", "spend": "36"},
            {"id": "b", "baseline": "40.30", "spend": "44.30"},
        ],
    }
    assert run_scenario(values, tmp_path)["status"] == "calculated"
    values["channels"][0]["spend"] = "35.99"
    values["channels"][1]["spend"] = "44.31"
    assert run_scenario(values, tmp_path)["status"] == "infeasible"


def test_contribution_requires_margin_and_cost_is_deducted(tmp_path):
    payload = {"type": "assumptions", "objective": "contribution", "budget": "100", "channels": [
        {"id": "a", "baseline": 50, "spend": 100, "unitPrice": 2, "baselineUnitPrice": 4, "returnPerUnit": 9, "margin": ".5"},
    ]}
    result = run_scenario(payload, tmp_path)
    assert Decimal(result["estimatedOutcome"]) == Decimal(125)
    assert Decimal(result["baselineOutcome"]) == Decimal("6.25")
    assert Decimal(result["deltaOutcome"]) == Decimal("118.75")
    del payload["channels"][0]["margin"]
    with pytest.raises(AnalysisError, match="margin"):
        run_scenario(payload, tmp_path)


def test_invalid_artifact_id_cannot_reference_paths(tmp_path):
    with pytest.raises(AnalysisError, match="gyldigt id"):
        run_scenario({
            "type": "model", "modelArtifact": "../another-job", "budget": 100,
            "channels": [{"id": "search", "baseline": 100}],
        }, tmp_path)
