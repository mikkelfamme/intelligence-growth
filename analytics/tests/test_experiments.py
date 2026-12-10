from datetime import date, timedelta
import json
from pathlib import Path

import pytest

from growth_analytics.common import AnalysisError
from growth_analytics.experiments import analyse, design


CASE_PATH = Path(__file__).resolve().parents[2] / "ACCEPTANCE_FIXTURES.json"
CASES = {case["id"]: case for case in json.loads(CASE_PATH.read_text())["cases"]}


@pytest.mark.parametrize("case_id", ["N15", "N16", "N17", "N18", "N19"])
def test_binary_acceptance_cases(case_id):
    case = CASES[case_id]
    result = analyse({**case["input"], "method": "binary"})
    expected = case["expected"]
    for fixture, result_field in {
        "risk_difference": "riskDifference",
        "incremental_converters_in_treatment": "incrementalConvertersInTreatment",
        "relative_lift": "relativeLift",
        "conclusion": "conclusion",
        "reason": "relativeLiftReason",
    }.items():
        if fixture in expected:
            value = expected[fixture]
            assert result[result_field] == (pytest.approx(value) if isinstance(value, (int, float)) else value)
    if "ci_lower" in expected:
        assert result["interval"] == pytest.approx(
            [expected["ci_lower"], expected["ci_upper"]], abs=expected["absolute_tolerance"],
        )


def test_N20_proportion_method_checks_units_and_outcome_type():
    data = CASES["N20"]["input"]
    with pytest.raises(AnalysisError, match="binære") as error:
        analyse({"method": "binary", **data})
    assert error.value.code == "validation_error"
    with pytest.raises(AnalysisError, match="randomiseringsenhed"):
        analyse({"method": "binary", "unit": "geo_cluster"})


@pytest.mark.parametrize(("x_t", "x_c", "n", "margin", "outcome"), [
    (295, 300, 10000, .01, "noninferior"),
    (100, 300, 10000, .01, "negative"),
    (25, 30, 1000, .01, "inconclusive"),
])
def test_noninferiority_and_scaled_economics(x_t, x_c, n, margin, outcome):
    result = analyse({
        "method": "exclusion", "margin": margin, "currency": "DKK",
        "treatment": {"n": n, "x": x_t, "spend": "500", "revenue": "1200", "contribution": "500"},
        "control": {"n": n, "x": x_c, "spend": "800", "revenue": "1400", "contribution": "900"},
    })
    assert result["conclusion"] == outcome
    assert result["nonInferiority"]["documented"] == (outcome == "noninferior")
    assert result["economics"]["saving"] == "300"
    assert result["economics"]["netAfterMarketing"] == "-100"
    assert result["economics"]["iCPA"] is None


def test_individual_revenue_uses_observed_zero_and_seeded_bootstrap():
    payload = {
        "method": "revenue", "bootstrapDraws": 300, "seed": 27,
        "rows": [
            {"unit": f"t-{i}", "group": "treatment", "outcome": value} for i, value in enumerate([0, 300, 600, 450, 0, 350])
        ] + [
            {"unit": f"c-{i}", "group": "control", "outcome": value} for i, value in enumerate([0, 0, 100, 250])
        ],
        "treatment": {"spend": "200"},
        "control": {"spend": "0"},
    }
    first = analyse(payload)
    second = analyse(payload)
    assert first == second
    assert first["treatmentMean"] == pytest.approx(1700 / 6)
    assert first["controlMean"] == pytest.approx(350 / 4)
    assert first["incrementalRevenueInTreatment"] == pytest.approx(1175)
    assert first["economics"]["deltaRevenue"] == "1175"
    assert first["diagnostics"]["analysisPopulation"] == "intention_to_treat"
    invalid = {**payload, "rows": [{**payload["rows"][0], "outcome": None}, *payload["rows"][1:]]}
    assert analyse(invalid)["conclusion"] == "not_estimable"


def test_cluster_randomization_inference_counts_clusters():
    rows = [
        {"unit": f"cluster-{index}", "group": "treatment" if index < 4 else "control", "outcome": x}
        for index, x in enumerate([30, 31, 32, 33, 10, 11, 12, 13])
    ]
    result = analyse({"method": "cluster", "unit": "geo_cluster", "rows": rows, "seed": 288})
    assert result["treatmentClusters"] == 4
    assert result["controlClusters"] == 4
    assert result["permutations"] == 70
    assert result["pValue"] == pytest.approx(2 / 70)
    assert result["deltaPerCluster"] == 20
    assert result["conclusion"] == "positive"
    with pytest.raises(AnalysisError, match="én gang"):
        analyse({"method": "cluster", "rows": [*rows, rows[-1]]})


def test_matched_geo_reconstructs_pre_intervention_and_reports_sensitivity():
    start = date(2027, 1, 4)
    rows = []
    for index in range(10):
        when = (start + timedelta(weeks=index)).isoformat()
        a = 80 + index * 2 + (index % 2) * 5
        b = 120 + index + ((index + 1) % 3) * 2
        rows.extend([
            {"geo": "a", "week": when, "outcome": a},
            {"geo": "b", "week": when, "outcome": b},
            {"geo": "treated", "week": when, "outcome": .3 * a + .7 * b + (10 if index >= 8 else 0)},
        ])
    result = analyse({
        "method": "matched_geo", "targetGeo": "treated", "rows": rows,
        "postStart": "2027-03-01",
    })
    assert result["preWeeks"] == 8
    assert result["postWeeks"] == 2
    assert result["causality"] == "conditional_observational"
    assert result["donorWeights"] == pytest.approx({"a": .3, "b": .7}, abs=1e-5)
    assert result["incrementalOutcome"] == pytest.approx(20, abs=1e-4)
    assert set(result["leaveOneDonorOut"]) == {"a", "b"}
    assert result["interval"] is None


def test_design_sample_size_depends_on_absolute_effect_and_maturity_stops_analysis():
    base = {"method": "binary", "baseline": 0.025, "mde": .005}
    for expected in (design(base), design({**base, "mde": .01})):
        assert expected["status"] == "planned"
        assert expected["treatmentUnits"] + expected["controlUnits"] == expected["totalUnits"]
    assert design(base)["totalUnits"] > design({**base, "mde": .01})["totalUnits"]
    assert design({"method": "binary", "mde": .005})["status"] == "pilot_needed"
    result = analyse({**base, "maturesAt": "2027-02-01T00:00:00+01:00", "asOf": "2027-01-31T21:00:00Z"})
    assert result["status"] == "awaiting_maturation"


def test_wrong_assignment_ratio_horizon_and_contamination_do_not_get_ignored():
    source = {"method": "binary", "treatment": {"n": 1200, "x": 70}, "control": {"n": 600, "x": 38}}
    assert analyse({**source, "treatmentShare": .5})["conclusion"] == "not_estimable"
    assert analyse({**source, "eligibleUnitTotal": 1810})["conclusion"] == "not_estimable"
    rows = [
        {"unit": "t", "group": "treatment", "outcome": 1, "observedDays": 30, "contaminated": True},
        {"unit": "c", "group": "control", "outcome": 0, "observedDays": 15},
    ]
    assert "observationstid" in analyse({"method": "binary", "rows": rows})["reason"]
    rows[1]["observedDays"] = 30
    assert "Kontaminering" in analyse({"method": "binary", "rows": rows, "maxContamination": 0.1})["reason"]


def test_landing_platform_and_before_after_keep_their_own_evidence_definitions():
    result = analyse({"method": "before_after", "before": [0, 0], "after": [80, 120]})
    assert result["causality"] == "descriptive"
    assert result["absoluteChange"] == 100
    assert result["relativeChange"] is None
    assert result["interval"] is None
    source = {"provider": "Google Ads", "estimator": "Reported geo lift", "unit": "geo", "definition": "Incremental visits", "window": "30d", "source": "file-27", "estimate": 12, "interval": [2, 15], "extra": {"model": "vendor-v1"}}
    assert analyse({"method": "platform_lift", "study": source})["providerStudy"] == source
    result = analyse({"method": "landing_ab", "unit": "session", "treatment": {"n": 40, "x": 5}, "control": {"n": 40, "x": 4}})
    assert result["causality"] == "landing_variant_only"
    with pytest.raises(AnalysisError, match="valuta"):
        analyse({"method": "binary", "treatment": {"n": 50, "x": 2, "currency": "USD"}, "control": {"n": 50, "x": 1, "currency": "DKK"}})
