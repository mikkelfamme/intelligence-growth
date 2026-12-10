from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_EVEN, ROUND_CEILING, ROUND_FLOOR, localcontext
from pathlib import Path
from typing import Annotated, Literal

import numpy as np
from pydantic import Field, FiniteFloat
from scipy.optimize import Bounds, LinearConstraint, milp

from .common import AnalysisError, checksum, code_version
from .datasets import Currency, Label, StrictModel, validate_schema
from .model import ALLOWED_DIAGNOSTIC_MODES, interval, load_artifact, setup_cpu


Amount = Annotated[Decimal, Field(ge=0, le=10**12)]
PositiveAmount = Annotated[Decimal, Field(gt=0, le=10**12)]
Fraction = Annotated[Decimal, Field(ge=0, le=1)]


class Channel(StrictModel):
    id: Label
    baseline: Amount
    min: Amount = Decimal(0)
    max: Amount | None = None
    binding: Amount = Decimal(0)
    locked: bool = False
    maxChange: Amount | None = None
    maxChangePct: Fraction | None = None
    spend: Amount | None = None
    unitPrice: PositiveAmount | None = None
    baselineUnitPrice: PositiveAmount | None = None
    returnPerUnit: Amount | None = None
    halfSaturationUnits: PositiveAmount | None = None
    margin: Fraction | None = None


class Scenario(StrictModel):
    type: Literal["budget", "assumptions", "model"]
    budget: Amount
    channels: Annotated[list[Channel], Field(min_length=1, max_length=24)]
    currency: Currency = "DKK"
    minorUnits: int = Field(default=2, ge=0, le=6)
    objective: Literal["revenue", "contribution", "kpi"] = "revenue"
    modelArtifact: Label | None = None
    modelInputChecksum: Label | None = None
    baselineSnapshot: Label | None = None
    allowDiagnostic: bool = False
    horizonWeeks: int = Field(default=4, ge=1, le=52)
    startWeek: date | None = None
    weekWeights: Annotated[list[Amount], Field(max_length=52)] = Field(default_factory=list)
    geos: Annotated[list[Label], Field(max_length=100)] = Field(default_factory=list)
    gapNoDelivery: bool = False
    gridPoints: int = Field(default=15, ge=5, le=31)
    intervalLevel: FiniteFloat = Field(default=0.90, ge=0.5, le=0.99)


def _money(number: Decimal) -> str:
    return format(number, "f")


def _read(payload: dict) -> tuple[Scenario, list[int], list[int], list[int], int, int]:
    scenario = validate_schema(Scenario, payload, "Scenariet")
    factor = 10 ** scenario.minorUnits

    def minor(number: Decimal, label: str) -> int:
        value = number * factor
        if value != value.to_integral_value():
            raise AnalysisError(f"{label} skal kunne udtrykkes i hele afregningsenheder i {scenario.currency}.")
        return int(value)

    budget = minor(scenario.budget, "Budgettet")
    if budget > 10**15:
        raise AnalysisError("Scenariebudgettet overskrider den præcise beregningsgrænse.")
    minima, maxima, baselines = [], [], []
    ids = {channel.id for channel in scenario.channels}
    if len(ids) != len(scenario.channels):
        raise AnalysisError("Kanalernes id'er skal være entydige.")
    for channel in scenario.channels:
        base = minor(channel.baseline, "Baseline")
        low = max(minor(channel.min, "Kanalminimum"), minor(channel.binding, "Kanalaftale"))
        high = minor(channel.max, "Kanalmaksimum") if channel.max is not None else budget
        if channel.maxChange is not None:
            step = minor(channel.maxChange, "Maksimal ændring")
            low = max(low, base - step)
            high = min(high, base + step)
        if channel.maxChangePct is not None:
            step = Decimal(base) * channel.maxChangePct
            low = max(low, int((base - step).to_integral_value(rounding=ROUND_CEILING)))
            high = min(high, int((base + step).to_integral_value(rounding=ROUND_FLOOR)))
        if channel.locked:
            low, high = max(low, base), min(high, base)
        minima.append(low)
        maxima.append(high)
        baselines.append(base)
    return scenario, minima, maxima, baselines, budget, factor


def _infeasible(scenario: Scenario, reasons: list[str], minimums: list[int], maximums: list[int], factor: int) -> dict:
    return {
        "type": scenario.type, "status": "infeasible", "reasons": reasons, "allocation": None,
        "budget": _money(scenario.budget), "currency": scenario.currency,
        "constraints": [
            {"id": channel.id, "min": _money(Decimal(lo) / factor), "max": _money(Decimal(hi) / factor)}
            for channel, lo, hi in zip(scenario.channels, minimums, maximums)
        ],
    }


def _rebalance(allocation: list[int], minima: list[int], maxima: list[int], budget: int, proportional: bool) -> list[int]:
    result = [min(hi, max(lo, value)) for value, lo, hi in zip(allocation, minima, maxima)]
    leftover = budget - sum(result)
    if leftover == 0:
        return result
    increase = leftover > 0
    remaining = abs(leftover)
    capacities = [hi - value if increase else value - lo for value, lo, hi in zip(result, minima, maxima)]
    denominator = sum(capacities)
    if proportional and denominator:
        requested = [remaining * capacity // denominator for capacity in capacities]
        result = [value + delta if increase else value - delta for value, delta in zip(result, requested)]
        capacities = [capacity - delta for capacity, delta in zip(capacities, requested)]
        remaining -= sum(requested)
    for index, cap in enumerate(capacities):
        applied = min(cap, remaining)
        result[index] += applied if increase else -applied
        remaining -= applied
    if remaining or sum(result) != budget:
        raise AnalysisError("Scenariets allokering kunne ikke afstemmes med budgettet.", "data_not_ready")
    return result


def _timing(scenario: Scenario) -> list[Decimal]:
    if not scenario.weekWeights:
        return [Decimal(1) / scenario.horizonWeeks] * scenario.horizonWeeks
    if len(scenario.weekWeights) != scenario.horizonWeeks or not sum(scenario.weekWeights):
        raise AnalysisError("Ugefordelingens længde skal svare til perioden og have en positiv totalvægt.")
    denominator = sum(scenario.weekWeights)
    return [weight / denominator for weight in scenario.weekWeights]


def _per_week(value: int, factor: int, weights: list[Decimal]) -> list[str]:
    numeric = [int((value * weight).to_integral_value(rounding=ROUND_FLOOR)) for weight in weights]
    residual = value - sum(numeric)
    fractions = [value * weight - part for weight, part in zip(weights, numeric)]
    order = sorted(range(len(numeric)), key=lambda index: (-fractions[index], index))
    if not 0 <= residual <= len(numeric):
        raise AnalysisError("Ugefordelingen kunne ikke afstemmes med kanalbeløbet.", "data_not_ready")
    for index in order[:residual]:
        numeric[index] += 1
    return [_money(Decimal(one) / factor) for one in numeric]


def _assumptions(scenario: Scenario) -> None:
    if scenario.objective == "kpi":
        raise AnalysisError("Antagelsesbaserede scenarier bruger omsætning eller dækningsbidrag som mål.")
    if any(channel.unitPrice is None or channel.returnPerUnit is None for channel in scenario.channels):
        raise AnalysisError("Antagelsesbaseret beregning kræver en pris og forventet respons pr. enhed for hver kanal.")
    if scenario.objective == "contribution" and any(channel.margin is None for channel in scenario.channels):
        raise AnalysisError("Beregningsmålet dækningsbidrag kræver kendt margin for hver kanal.")


def _response(channel: Channel, spend: Decimal, baseline=False) -> tuple[Decimal, Decimal, Decimal | None]:
    price = (channel.baselineUnitPrice or channel.unitPrice) if baseline else channel.unitPrice
    volume = spend / price
    response = volume * channel.returnPerUnit
    if channel.halfSaturationUnits:
        response = response / (1 + volume / channel.halfSaturationUnits)
    after_cost = response * channel.margin - spend if channel.margin is not None else None
    return volume, response, after_cost


class ModelResponse:
    def __init__(self, request: Scenario, artifacts: Path):
        import os

        if not request.modelArtifact:
            raise AnalysisError("Vælg en gemt modelartefakt til modelscenariet.", "data_not_ready")
        model, dataset, specification, result = load_artifact(artifacts, request.modelArtifact)
        if request.modelInputChecksum and request.modelInputChecksum != result["provenance"]["inputChecksum"]:
            raise AnalysisError("Scenariets snapshot matcher ikke modellens træningsgrundlag.", "version_conflict")
        if request.baselineSnapshot and request.baselineSnapshot != result.get("snapshotId"):
            raise AnalysisError("Baseline kommer fra et andet datasnapshot end modellen.", "version_conflict")
        if request.currency != dataset.currency:
            raise AnalysisError("Valutaen i scenariet matcher ikke modellen.")
        if {channel.id for channel in request.channels} != set(dataset.channels):
            raise AnalysisError("Scenariet skal have præcis de modellerede kanaler.")
        self.diagnostic_only = result["status"] != "validated"
        if self.diagnostic_only and not (
            request.allowDiagnostic and dataset.evidenceMode == "synthetic"
            and os.environ.get("APP_MODE", "development") in ALLOWED_DIAGNOSTIC_MODES
        ):
            raise AnalysisError("Budgetanbefaling kræver beståede modeldiagnostikker.", "data_not_ready")
        if request.objective == "contribution" and any(channel.margin is None for channel in request.channels):
            raise AnalysisError("Modelmålet dækningsbidrag kræver dokumenterede kanalmarginer.")
        self.use_kpi = request.objective == "kpi"
        if model.revenue_per_kpi is None:
            if not self.use_kpi:
                raise AnalysisError("Modellen mangler dokumenteret omregning fra KPI til omsætning.", "data_not_ready")
        if self.use_kpi and dataset.kpiType == "revenue":
            raise AnalysisError("En omsætningsmodel skal bruge omsætning eller dækningsbidrag som mål.")

        self.model = model
        self.dataset = dataset
        self.result = result
        self.specification = specification
        self.request = request
        self.media = np.asarray(model.input_data.media, dtype=float)
        self.spend = np.asarray(model.input_data.media_spend, dtype=float)
        self.order = [dataset.channels.index(channel.id) for channel in request.channels]
        time = sorted({row.week for row in dataset.rows})
        self.start = request.startWeek or time[-1] + timedelta(days=7)
        gap = (self.start - time[-1]).days // 7 - 1
        if self.start.weekday() != 0 or gap < 0 or gap > 26 or (gap and not request.gapNoDelivery):
            raise AnalysisError("Modelperioden skal starte mandag efter træningsperioden. Ved et senere starttidspunkt kræves en eksplicit antagelse om nul levering i mellemrummet.")
        self.gap = gap
        all_geos = list(model.input_data.geo.values)
        if request.geos and (model.is_national or set(request.geos) - set(all_geos) or len(set(request.geos)) != len(request.geos)):
            raise AnalysisError("Geografifilteret skal matche adskilte geografier i modellen.")
        self.geo_indices = [index for index, geo in enumerate(all_geos) if not request.geos or geo in request.geos]
        self.geos = list(request.geos) or [str(geo) for geo in all_geos]
        historical_media = self.media[self.geo_indices].sum(axis=(0, 1))
        historical_spend = self.spend[self.geo_indices].sum(axis=(0, 1))
        if np.any(historical_media <= 0) or np.any(historical_spend <= 0):
            raise AnalysisError("Mediepriser kan ikke afstemmes for alle kanaler i det valgte scope.", "data_not_ready")
        self.observed_unit_price = (historical_spend / historical_media)[self.order]
        self.price_scenario = np.array([
            float(channel.unitPrice) if channel.unitPrice is not None else self.observed_unit_price[index]
            for index, channel in enumerate(request.channels)
        ])
        self.price_baseline = np.array([
            float(channel.baselineUnitPrice) if channel.baselineUnitPrice is not None else self.observed_unit_price[index]
            for index, channel in enumerate(request.channels)
        ])
        recent = self.media[self.geo_indices, -13:, :].sum(axis=1)
        totals = recent.sum(axis=0)
        if np.any(totals <= 0):
            recent = self.media[self.geo_indices].sum(axis=1)
            totals = recent.sum(axis=0)
        self.geography_mix = recent / totals
        self.weeks = np.array(_timing(request), dtype=float)
        self.history = min(specification.maxLag, self.media.shape[1])
        from meridian.analysis.analyzer import Analyzer
        self.analyser = Analyzer(model)

    def draws(self, budgets: np.ndarray, baseline=False) -> np.ndarray:
        from meridian.analysis.analyzer import DataTensors

        price = self.price_baseline if baseline else self.price_scenario
        units = np.empty_like(budgets, dtype=float)
        units[self.order] = budgets / price
        future = np.zeros((self.model.n_geos, self.request.horizonWeeks, len(units)), dtype=np.float32)
        for index, geo_index in enumerate(self.geo_indices):
            future[geo_index] = self.weeks[:, None] * units[None, :] * self.geography_mix[index]
        historical = self.media[:, self.media.shape[1] - self.history:, :]
        gap = np.zeros((self.model.n_geos, self.gap, len(units)), dtype=np.float32)
        media = np.concatenate([historical, gap, future], axis=1)
        mask = [False] * (self.history + self.gap) + [True] * self.request.horizonWeeks
        revenue_per_kpi = None
        if self.model.revenue_per_kpi is not None:
            rates = np.asarray(self.model.revenue_per_kpi)[:, -13:].mean(axis=1)
            revenue_per_kpi = np.tile(rates[:, None], (1, media.shape[1]))
        tensors = DataTensors(media=media, revenue_per_kpi=revenue_per_kpi)
        output = self.analyser.incremental_outcome(
            use_posterior=True, use_kpi=self.use_kpi, new_data=tensors,
            selected_times=mask, media_selected_times=mask, include_non_paid_channels=False,
            batch_size=64,
        )
        return np.asarray(output).reshape(-1, len(units))[:, self.order]

    def objective_values(self, draws: np.ndarray, budgets: np.ndarray) -> np.ndarray:
        if self.request.objective != "contribution":
            return draws
        margins = np.array([float(channel.margin) for channel in self.request.channels])
        return draws * margins - budgets

    def bounds_warnings(self, baseline: np.ndarray, current: np.ndarray) -> list[dict]:
        scope_spend = self.spend[self.geo_indices].sum(axis=0)[:, self.order]
        scope_media = self.media[self.geo_indices].sum(axis=0)[:, self.order]
        warnings = []
        for index, channel in enumerate(self.request.channels):
            lower = float(scope_spend[:, index].min())
            upper = float(scope_spend[:, index].max())
            media_lower = float(scope_media[:, index].min())
            media_upper = float(scope_media[:, index].max())
            def outside(amount, price):
                spend = amount * self.weeks
                media = spend / price
                return bool((spend < lower - 1e-9).any() or (spend > upper + 1e-9).any() or (media < media_lower - 1e-9).any() or (media > media_upper + 1e-9).any())
            for name, values, price in [("baseline", baseline, self.price_baseline), ("scenario", current, self.price_scenario)]:
                if outside(values[index], price[index]):
                    warnings.append({"id": channel.id, "allocation": name, "minWeeklySpend": lower, "maxWeeklySpend": upper, "minWeeklyMedia": media_lower, "maxWeeklyMedia": media_upper})
        return warnings


def _optimise_piecewise(minima: list[int], maxima: list[int], budget: int, objective_grid) -> tuple[list[int], str]:
    if budget == 0:
        return minima, "unique_feasible_allocation"
    if sum(minima) == budget:
        return minima, "unique_feasible_allocation"
    capped = [min(hi, budget - sum(minima) + low) for low, hi in zip(minima, maxima)]
    if sum(capped) == budget:
        return capped, "unique_feasible_allocation"
    x, y = objective_grid(minima, capped)
    graph = []
    for channel in range(len(minima)):
        for index in range(x.shape[0] - 1):
            if x[index, channel] == x[index + 1, channel] and index > 0:
                continue
            graph.append((channel, x[index, channel], x[index + 1, channel], y[index, channel], y[index + 1, channel]))
    segments = len(graph)
    rows = len(minima) + 1 + segments
    matrix = np.zeros((rows, 2 * segments))
    target_lower = np.r_[np.ones(len(minima) + 1), np.full(segments, -np.inf)]
    target_upper = np.r_[np.ones(len(minima) + 1), np.zeros(segments)]
    costs = np.zeros(2 * segments)
    relative_scale = max(float(np.max(np.abs(y - y[0, :]))), 1e-10)
    for index, (channel, a, b, y_a, y_b) in enumerate(graph):
        matrix[channel, index] = 1
        matrix[len(minima), index] = a / budget
        matrix[len(minima), segments + index] = (b - a) / budget
        matrix[len(minima) + 1 + index, index] = -1
        matrix[len(minima) + 1 + index, segments + index] = 1
        costs[index] = -(y_a - y[0, channel]) / relative_scale
        costs[segments + index] = -(y_b - y_a) / relative_scale
    result = milp(
        c=costs, integrality=np.r_[np.ones(segments), np.zeros(segments)],
        bounds=Bounds(np.zeros(segments * 2), np.ones(segments * 2)),
        constraints=LinearConstraint(matrix, target_lower, target_upper),
        options={"time_limit": 20.0, "mip_rel_gap": 1e-6},
    )
    if result.x is None:
        raise AnalysisError("Optimeringen nåede ingen løsning inden for den afgrænsede køretid.", "data_not_ready")
    amounts = np.zeros(len(minima))
    for index, (channel, a, b, _, _) in enumerate(graph):
        amounts[channel] += a * result.x[index] + (b - a) * result.x[segments + index]
    repaired = _rebalance([round(value) for value in amounts], minima, maxima, budget, proportional=False)
    return repaired, "piecewise_milp_optimal" if result.success else "piecewise_milp_feasible"


def run_scenario(payload: dict, artifacts: Path, optimise=False) -> dict:
    scenario, minima, maxima, baseline, budget, factor = _read(payload)
    reasons = []
    for channel, low, high in zip(scenario.channels, minima, maxima):
        if low > high:
            reasons.append(f"{channel.id} har uforenelige bindinger, lås eller interval.")
    if sum(minima) > budget:
        reasons.append("Summen af minimummer og bindinger overstiger totalbudgettet.")
    if sum(maxima) < budget:
        reasons.append("Summen af kanalernes maksimummer er under totalbudgettet.")
    if reasons:
        return _infeasible(scenario, reasons, minima, maxima, factor)

    weights = _timing(scenario)
    model = None
    if scenario.type == "assumptions":
        _assumptions(scenario)
    elif scenario.type == "model":
        setup_cpu()
        model = ModelResponse(scenario, artifacts)

    allocation = _rebalance(baseline, minima, maxima, budget, proportional=True)
    algorithm = "proportional_remaining_capacity" if allocation != baseline else "baseline"
    if optimise and scenario.type != "budget":
        def grid(floors, ceilings):
            axis = np.linspace(floors, ceilings, scenario.gridPoints)
            values = []
            for row in axis:
                if model:
                    float_budgets = row / factor
                    values.append(model.objective_values(model.draws(float_budgets), float_budgets).mean(axis=0))
                else:
                    responses = [_response(channel, Decimal(str(spend)) / factor) for channel, spend in zip(scenario.channels, row)]
                    values.append([float(value[2 if scenario.objective == "contribution" else 1]) for value in responses])
            return axis, np.array(values)
        allocation, algorithm = _optimise_piecewise(minima, maxima, budget, grid)
    elif not optimise and any(channel.spend is not None for channel in scenario.channels):
        if any(channel.spend is None for channel in scenario.channels):
            raise AnalysisError("Angiv den alternative fordeling for alle kanaler.")
        values = [channel.spend * factor for channel in scenario.channels]
        if any(value != value.to_integral_value(rounding=ROUND_HALF_EVEN) for value in values):
            raise AnalysisError("Alle beløb skal bruge hele afregningsenheder.")
        allocation = [int(value) for value in values]
        if sum(allocation) != budget or any(not low <= value <= high for value, low, high in zip(allocation, minima, maxima)):
            return _infeasible(scenario, ["Den indtastede allokering overtræder totalbudget eller mindst én kanalconstraint."], minima, maxima, factor)
        algorithm = "explicit_allocation"

    results = []
    for channel, planned, old, low, high in zip(scenario.channels, allocation, baseline, minima, maxima):
        results.append({
            "id": channel.id, "spend": _money(Decimal(planned) / factor), "baseline": _money(Decimal(old) / factor),
            "change": _money(Decimal(planned - old) / factor), "lowerBound": _money(Decimal(low) / factor),
            "upperBound": _money(Decimal(high) / factor), "weeklySpend": _per_week(planned, factor, weights),
            "locked": channel.locked, "binding": _money(channel.binding),
        })

    output = {
        "status": "calculated", "type": scenario.type, "allocation": results, "algorithm": algorithm,
        "budget": _money(scenario.budget), "totalSpend": _money(Decimal(sum(allocation)) / factor),
        "baselineSpend": _money(Decimal(sum(baseline)) / factor), "currency": scenario.currency,
        "horizonWeeks": scenario.horizonWeeks, "objective": scenario.objective if scenario.type != "budget" else None,
        "optimised": optimise and scenario.type != "budget",
        "provenance": {"inputChecksum": checksum(payload), "codeVersion": code_version(), "schemaVersion": "1.0"},
    }
    if scenario.type == "budget":
        output["limitations"] = ["Fordelingsregnestykke uden beregning af ekstra salg eller effekt."]
    elif scenario.type == "assumptions":
        current_total = baseline_total = Decimal(0)
        objective_pos = 2 if scenario.objective == "contribution" else 1
        for row, channel, current, original in zip(results, scenario.channels, allocation, baseline):
            with localcontext() as precision:
                precision.prec = 30
                updated = _response(channel, Decimal(current) / factor)
                old = _response(channel, Decimal(original) / factor, baseline=True)
            row["units"] = _money(updated[0])
            row["assumedRevenue"] = _money(updated[1])
            row["contributionAfterMarketing"] = _money(updated[2]) if updated[2] is not None else None
            row["assumptions"] = channel.model_dump(mode="json", include={"unitPrice", "baselineUnitPrice", "returnPerUnit", "halfSaturationUnits", "margin"})
            current_total += updated[objective_pos]
            baseline_total += old[objective_pos]
        output.update({
            "estimatedOutcome": _money(current_total), "baselineOutcome": _money(baseline_total),
            "deltaOutcome": _money(current_total - baseline_total), "interval": None,
            "limitations": ["Resultat under de indtastede pris-, respons- og marginantagelser."],
        })
    else:
        current = np.array(allocation, dtype=float) / factor
        original = np.array(baseline, dtype=float) / factor
        draws = model.draws(current)
        base_draws = model.draws(original, baseline=True)
        scenario_objective = model.objective_values(draws, current)
        base_objective = model.objective_values(base_draws, original)
        equivalent = scenario_objective - base_objective
        for index, result in enumerate(results):
            result["incrementalOutcome"] = interval(draws[:, index], scenario.intervalLevel)
            result["deltaOutcome"] = interval(equivalent[:, index], scenario.intervalLevel)
            result["historicalUnitPrice"] = float(model.observed_unit_price[index])
            result["scenarioUnitPrice"] = float(model.price_scenario[index])
        extrapolation = model.bounds_warnings(original, current)
        output.update({
            "estimatedOutcome": interval(scenario_objective.sum(axis=1), scenario.intervalLevel),
            "baselineOutcome": interval(base_objective.sum(axis=1), scenario.intervalLevel),
            "deltaOutcome": interval(equivalent.sum(axis=1), scenario.intervalLevel),
            "interval": interval(equivalent.sum(axis=1), scenario.intervalLevel),
            "posteriorDraws": len(draws), "modelArtifact": scenario.modelArtifact,
            "snapshotId": model.result["snapshotId"], "modelInputChecksum": model.result["provenance"]["inputChecksum"],
            "modelVersion": model.result["provenance"]["engineVersion"], "modelStatus": model.result["status"],
            "diagnosticOnly": model.diagnostic_only, "recommendationEligible": not model.diagnostic_only and not extrapolation,
            "extrapolation": extrapolation, "geos": model.geos, "startWeek": model.start.isoformat(),
            "limitations": [
                "Meridian estimerer betinget ekstra udfald fra de planlagte medier.",
                "Baseline og scenarie bruger de samme posteriortræk i deres forskel.",
                "Mediemix over geografier antages som de seneste 13 uger; samme kendte mediehistorik bruges til opstartens adstock.",
                "Optimering bruger en stykvis lineær tilnærmelse og genberegner den valgte fordeling i den fulde model." if optimise else "Intervaller medregner modelusikkerhed under de angivne priser.",
            ],
        })
        if model.diagnostic_only:
            output["limitations"].append("Syntetisk model med uafklaret diagnostik. Scenariet er kun til inspektion.")
    return output
