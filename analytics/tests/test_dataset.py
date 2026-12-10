from copy import deepcopy
from datetime import date, timedelta

import pytest

from growth_analytics.common import AnalysisError, checksum
from growth_analytics.datasets import locked_data, resolve_dataset, synthetic_dataset
from growth_analytics.model import model_audit


@pytest.mark.parametrize(("fixture", "scope", "weeks", "count"), [
    ("short", "national", 8, 1),
    ("national", "national", 156, 1),
    ("geo", "geo", 104, 3),
])
def test_training_data_guard_and_fixture_grain(fixture, scope, weeks, count):
    result = model_audit({"fixture": fixture})
    assert result["weeks"] == weeks
    assert result["scope"] == scope
    assert len(result["geos"]) == count
    assert result["status"] == ("insufficient_history" if fixture == "short" else "ready_to_fit")
    assert result["channelResults"] is None
    assert len(result["channels"]) == len(result["variation"]) == 4


def test_gap_grain_coverage_currency_covariates_and_tracking_revision():
    standard = locked_data(synthetic_dataset())
    misses = deepcopy(standard)
    del misses["rows"][25]
    misses["rows"][21]["spend"]["search"] = None
    misses["rows"][50]["currency"] = "USD"
    misses["rows"][55]["coverage"] = "partial"
    misses["rows"][59]["measurementVersion"] = "changed"
    misses["rows"].append(deepcopy(misses["rows"][0]))
    result = model_audit({"dataset": misses})
    assert result["status"] == "invalid_dataset"
    for word in ("gentagne", "mangler KPI", "valuta", "kildedækning", "kalenderen", "Målebrud"):
        assert any(word.lower() in reason.lower() for reason in result["issues"])


def test_paid_media_with_nearly_identical_variance_is_flagged():
    item = locked_data(synthetic_dataset())
    for row in item["rows"]:
        row["media"]["social"] = row["media"]["search"] * 2
    result = model_audit({"dataset": item})
    assert result["status"] == "invalid_dataset"
    assert any("varierer stort set identisk" in message for message in result["issues"])
    assert next(pair for pair in result["correlations"] if pair["left"] == "search" and pair["right"] == "social")["correlation"] == pytest.approx(1)


def test_lock_sorted_rows_same_digest_and_changed_measurement_requires_review():
    fixture = locked_data(synthetic_dataset())
    first = model_audit({"dataset": fixture})
    changed_order = {**fixture, "rows": list(reversed(fixture["rows"]))}
    second = model_audit({"dataset": changed_order})
    assert first["inputChecksum"] == second["inputChecksum"] == checksum(fixture)
    fixture["rows"][0]["kpi"] += 10
    assert model_audit({"dataset": fixture})["inputChecksum"] != first["inputChecksum"]


def test_absent_inputs_and_production_isolation(monkeypatch):
    assert model_audit({})["status"] == "not_connected"
    monkeypatch.setenv("APP_MODE", "production")
    with pytest.raises(AnalysisError, match="særskilt"):
        model_audit({"fixture": "national"})


def test_daily_data_constructs_calendar_weeks_and_keeps_missing_coverage():
    monday = date(2027, 1, 4)
    rows = [
        {
            "date": (monday + timedelta(days=i)).isoformat(), "geo": "national", "kpi": "2",
            "spend": {"search": "19.50"}, "media": {"search": i * 100}, "controls": {"holiday": int(i == 5), "temperature": 4 + i},
        }
        for i in range(7)
    ]
    raw = {
        "rows": rows, "kpi": "orders", "kpiType": "count", "kpiVerified": True, "evidenceMode": "synthetic",
        "channels": ["search"], "controls": ["holiday", "temperature"], "controlAggregation": {"holiday": "max", "temperature": "mean"},
    }
    result = resolve_dataset({"dailyDataset": raw})
    assert result.rows[0].week == monday
    assert result.rows[0].kpi == 14
    assert result.rows[0].spend == {"search": 136.5}
    assert result.rows[0].media == {"search": 2100}
    assert result.rows[0].controls == {"holiday": 1, "temperature": 7}
    assert result.preparationChecksum == resolve_dataset({"dailyDataset": {**raw, "rows": list(reversed(rows))}}).preparationChecksum
    result = resolve_dataset({"dailyDataset": {**raw, "rows": rows[1:]}})
    assert result.rows[0].coverage == "partial"
    assert result.rows[0].kpi is None
    assert result.rows[0].spend["search"] is None
    with pytest.raises(AnalysisError, match="dubletter"):
        resolve_dataset({"dailyDataset": {**raw, "rows": [*rows, rows[-1]]}})
