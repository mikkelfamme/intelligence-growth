from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from itertools import combinations
from math import ceil, comb, sqrt
from typing import Any

import numpy as np
from scipy.optimize import minimize
from scipy.stats import binomtest, norm
from statsmodels.stats.proportion import confint_proportions_2indep

from .common import AnalysisError, checksum, code_version, integer, iso_date, numeric, precise, probability, utc_time


METHODS = {"binary", "revenue", "exclusion", "cluster", "matched_geo", "landing_ab", "before_after", "platform_lift"}
MAX_UNIT_ROWS = 100_000


def _options(payload: dict) -> tuple[str, float, int]:
    method = payload.get("method")
    if not isinstance(method, str) or method not in METHODS:
        raise AnalysisError("Vælg en understøttet forsøgsmetode.")
    alpha = probability(payload.get("alpha", 0.05), "Alfa")
    return method, alpha, integer(payload.get("seed", 2701), "Seed", 1, 2**31 - 1)


def _not_estimable(reason: str, **details) -> dict:
    return {"conclusion": "not_estimable", "reason": reason, **details}


def design(payload: dict) -> dict:
    method, alpha, seed = _options(payload)
    power = probability(payload.get("power", 0.8), "Power")
    share = probability(payload.get("treatmentShare", 0.5), "Andel i behandling")
    provenance = {"schemaVersion": "1.0", "inputChecksum": checksum(payload), "codeVersion": code_version(), "seed": seed}
    plan = {"method": method, "alpha": alpha, "power": power, "treatmentShare": share, "provenance": provenance}

    if method in {"before_after", "matched_geo", "platform_lift"}:
        prompts = {
            "before_after": "Fastlæg sammenlignelige perioder, måledefinition og samtidige ændringer.",
            "matched_geo": "Fastlæg præ-/postperiode, donorområder uden intervention og placeboanalysen.",
            "platform_lift": "Fastlæg platformens estimator, randomiseringsenhed, vindue og rapportkilde.",
        }
        return {**plan, "status": "design_review", "totalUnits": None, "reason": prompts[method]}

    effect_value = payload.get("margin" if method == "exclusion" else "mde")
    if effect_value is None:
        return {**plan, "status": "pilot_needed", "totalUnits": None, "reason": "Angiv den mindste relevante effekt eller eksklusionsmarginen."}
    effect = numeric(effect_value, "Mindste relevante effekt")
    if effect <= 0:
        raise AnalysisError("Mindste relevante effekt eller margin skal være positiv.")

    outcome = _outcome(payload, method)
    is_noninferiority = method == "exclusion"
    z_alpha = norm.isf(alpha if is_noninferiority else alpha / 2)
    z_beta = norm.ppf(power)
    if z_alpha + z_beta <= 0:
        raise AnalysisError("Kombinationen af alfa og power giver ingen meningsfuld stikprøveplan.")
    if outcome == "binary":
        if payload.get("baseline") is None:
            return {
                **plan, "status": "pilot_needed", "totalUnits": None,
                "reason": "Baseline mangler. Brug et pilotforsøg eller en dokumenteret planlægningsantagelse.",
            }
        baseline = probability(payload["baseline"], "Kontrolrate")
        alternative = baseline if is_noninferiority else baseline + effect
        if alternative >= 1 or effect > 1:
            raise AnalysisError("Baseline og mindste effekt skal danne en gyldig alternativ konverteringsrate.")
        pooled = share * alternative + (1 - share) * baseline
        null_variance = pooled * (1 - pooled) * (1 / share + 1 / (1 - share))
        alt_variance = alternative * (1 - alternative) / share + baseline * (1 - baseline) / (1 - share)
        total = ((z_alpha * sqrt(null_variance) + z_beta * sqrt(alt_variance)) / effect) ** 2
        assumptions = {"baseline": baseline, "alternative": alternative, "absoluteEffect": effect}
    else:
        if payload.get("sd") is None:
            return {**plan, "status": "pilot_needed", "totalUnits": None, "reason": "Pilotdata skal give standardafvigelsen pr. randomiseret enhed."}
        sd = numeric(payload["sd"], "Standardafvigelse")
        if sd <= 0:
            raise AnalysisError("Standardafvigelsen skal være positiv.")
        total = (((z_alpha + z_beta) * sd) / effect) ** 2 * (1 / share + 1 / (1 - share))
        assumptions = {"sd": sd, "absoluteEffect": effect}

    if method == "cluster" and payload.get("planningUnit", "cluster") == "individual_with_icc":
        size = integer(payload.get("clusterSize"), "Gennemsnitlig klyngestørrelse", 2, 1_000_000)
        icc = numeric(payload.get("icc"), "Intraklyngekorrelation")
        if not 0 <= icc < 1:
            raise AnalysisError("Intraklyngekorrelation skal ligge mellem nul og én.")
        design_effect = 1 + (size - 1) * icc
        total = total * design_effect / size
        assumptions.update({"designEffect": design_effect, "icc": icc, "clusterSize": size})
    minimum_per_arm = 4 if method == "cluster" else 2
    per_treatment = max(minimum_per_arm, ceil(total * share))
    per_control = max(minimum_per_arm, ceil(total * (1 - share)))
    return {
        **plan,
        "status": "planned",
        "totalUnits": per_treatment + per_control,
        "treatmentUnits": per_treatment,
        "controlUnits": per_control,
        "unit": "cluster" if method == "cluster" else "individual",
        "sided": "one" if is_noninferiority else "two",
        "assumptions": assumptions,
        "estimator": "Normaltilnærmelse ved fast horisont",
    }


def _outcome(payload: dict, method: str) -> str:
    declared = payload.get("outcomeType", payload.get("outcome_type"))
    aliases = {"continuous_revenue": "revenue", "continuous": "revenue", "binary": "binary", "revenue": "revenue"}
    default = "revenue" if method in {"revenue", "cluster"} else "binary"
    kind = aliases.get(declared) if isinstance(declared, str) else default if declared is None else None
    if kind is None:
        raise AnalysisError("Udfaldstype skal være binær eller numerisk.")
    if method in {"binary", "exclusion"} and kind != "binary":
        raise AnalysisError("Newcombe/Wilson kræver binære udfald pr. individuel randomiseringsenhed.")
    if method == "revenue" and kind != "revenue":
        raise AnalysisError("Omsætningsmetoden kræver et numerisk udfald pr. individuel enhed.")
    return kind


@dataclass
class Observations:
    treatment: np.ndarray
    control: np.ndarray
    diagnostics: dict


def _collect_units(payload: dict, outcome: str, cluster: bool = False) -> Observations:
    rows = payload.get("rows")
    if not isinstance(rows, list) or len(rows) > MAX_UNIT_ROWS:
        raise AnalysisError(f"Udfald skal leveres med højst {MAX_UNIT_ROWS} rækker pr. randomiseret enhed.")
    ids: set[str] = set()
    skipped = missing = contaminated = 0
    collected: dict[str, list[float]] = {"treatment": [], "control": []}
    horizons: set[float] = set()
    horizon_count = 0
    for row in rows:
        if not isinstance(row, dict):
            raise AnalysisError("Hver udfaldsrække skal være et objekt.")
        identifier = row.get("unit")
        group = row.get("group")
        if not isinstance(identifier, str) or not identifier or len(identifier) > 128 or group not in ("treatment", "control"):
            raise AnalysisError("Hver række kræver en stabil enhed og dens oprindelige forsøgsgruppe.")
        if identifier in ids:
            raise AnalysisError("Hver randomiseret enhed må kun optræde én gang.")
        ids.add(identifier)
        if row.get("preregisteredIneligible") is True:
            if not payload.get("eligibilityRule"):
                raise AnalysisError("Fravalg af randomiserede enheder kræver en præregistreret kvalifikationsregel.")
            skipped += 1
            continue
        if row.get("observedDays") is not None:
            horizons.add(numeric(row["observedDays"], "Observationsdage"))
            horizon_count += 1
        if row.get("contaminated") is True:
            contaminated += 1
        value = row.get("outcome")
        if value is None:
            missing += 1
            continue
        if outcome == "binary" and (type(value) is not int or value not in (0, 1)):
            raise AnalysisError("Et binært udfald skal være heltallet 0 eller 1.")
        collected[group].append(numeric(value, "Udfald"))
    diagnostics = {
        "randomizedUnits": len(ids), "preregisteredIneligible": skipped,
        "missingOutcomes": missing, "contaminatedUnits": contaminated,
        "observationLengths": sorted(horizons),
        "partialHorizon": 0 < horizon_count < len(ids) - skipped,
        "analysisPopulation": "intention_to_treat",
        "randomizationUnit": "cluster" if cluster else "individual",
    }
    return Observations(np.array(collected["treatment"]), np.array(collected["control"]), diagnostics)


def _population_checks(payload: dict, diagnostics: dict, treatment_n: int, control_n: int) -> str | None:
    if diagnostics.get("missingOutcomes"):
        return "Der mangler registrerede udfald for randomiserede enheder."
    if len(diagnostics.get("observationLengths", [])) > 1 or diagnostics.get("partialHorizon"):
        return "De randomiserede enheder har uens eller ufuldstændige observationstider."
    if treatment_n <= 0 or control_n <= 0:
        return "Begge randomiserede grupper skal indeholde observerede enheder."
    if payload.get("eligibleUnitTotal") is not None:
        expected = integer(payload["eligibleUnitTotal"], "Forventede kvalificerede enheder", 1, 4_000_000_000)
        diagnostics["expectedEligibleUnits"] = expected
        if treatment_n + control_n != expected:
            return "Det observerede enhedsantal matcher ikke den kvalificerede randomiserede population."
    if payload.get("treatmentShare") is not None:
        share = probability(payload["treatmentShare"], "Præregistreret behandlingsandel")
        p_value = float(binomtest(treatment_n, treatment_n + control_n, share).pvalue)
        diagnostics["assignmentRatioPValue"] = p_value
        threshold = probability(payload.get("ratioAlpha", 0.001), "Grænse for sample-ratio mismatch")
        if p_value < threshold:
            return "Gruppestørrelserne stemmer ikke med den præregistrerede randomiseringsandel."
    contamination = diagnostics.get("contaminatedUnits", 0) / (treatment_n + control_n)
    if payload.get("maxContamination") is not None:
        maximum = numeric(payload["maxContamination"], "Maksimal kontaminering")
        if not 0 <= maximum <= 1:
            raise AnalysisError("Maksimal kontaminering skal ligge mellem 0 og 1.")
        if contamination > maximum:
            return "Kontaminering overstiger den præregistrerede grænse."
    return None


def _arm(payload: dict, name: str) -> tuple[int, int]:
    arm = payload.get(name)
    if arm is None:
        arm = {"n": payload.get(f"{name}_units"), "x": payload.get(f"{name}_successes")}
    if not isinstance(arm, dict):
        raise AnalysisError("Hver gruppe kræver antal randomiserede enheder og antal med binært udfald.")
    n = integer(arm.get("n"), "Gruppestørrelse", 0, 2_000_000_000)
    return n, integer(arm.get("x"), "Antal med udfald", 0, n)


def _sign(lower: float, upper: float) -> str:
    if lower > 0:
        return "positive"
    if upper < 0:
        return "negative"
    return "inconclusive"


def _economics(payload: dict, n_t: int, n_c: int, interval: tuple[float, float], extra: float | None) -> dict:
    treatment = payload.get("treatment", {})
    control = payload.get("control", {})
    if not isinstance(treatment, dict) or not isinstance(control, dict):
        raise AnalysisError("Økonomien kræver særskilte værdier for behandling og kontrol.")
    currencies = {value for value in (payload.get("currency"), treatment.get("currency"), control.get("currency")) if isinstance(value, str)}
    if len(currencies) > 1:
        raise AnalysisError("Forsøgsgruppernes økonomi kræver beløb i samme valuta.")
    factor = precise(n_t, "Behandlingsenheder") / precise(n_c, "Kontrolenheder")
    delta: dict[str, Any] = {}
    for field in ("revenue", "spend", "contribution"):
        treated = treatment.get(field)
        controlled = control.get(field)
        delta[field] = (
            precise(treated, field) - factor * precise(controlled, field)
            if treated is not None and controlled is not None else None
        )
    spend, revenue, contribution = delta["spend"], delta["revenue"], delta["contribution"]
    net = contribution - spend if contribution is not None and spend is not None else None
    revenue_only = interval[0] > 0
    no_control_spend = control.get("spend") is not None and precise(control["spend"], "Kontrolforbrug") == 0
    roas = revenue / spend if revenue_only and revenue is not None and spend is not None and spend > 0 else None
    cpa = spend / precise(extra, "Ekstra konverteringer") if revenue_only and no_control_spend and extra and extra > 0 and spend is not None and spend > 0 else None
    values = {
        "deltaRevenue": revenue, "deltaMarketingCost": spend,
        "deltaContribution": contribution, "netAfterMarketing": net,
        "saving": -spend if spend is not None else None,
        "iROAS": roas if no_control_spend else None,
        "iCPA": cpa,
        "returnOnExtraCost": roas if not no_control_spend else None,
    }
    return {**{key: format(value.normalize(), "f") if value is not None else None for key, value in values.items()}, "currency": next(iter(currencies), None)}


def _binary(payload: dict, alpha: float, method: str) -> dict:
    _outcome(payload, method)
    unit = payload.get("unit", payload.get("randomization_unit", "individual"))
    if unit not in {"individual", "user", "session"} or (unit == "session" and method != "landing_ab"):
        raise AnalysisError("Newcombe/Wilson kræver den individuelle randomiseringsenhed fra forsøget.")
    if "rows" in payload:
        sample = _collect_units(payload, "binary")
        n_t, n_c = len(sample.treatment), len(sample.control)
        x_t, x_c = int(sample.treatment.sum()), int(sample.control.sum())
        diagnostics = sample.diagnostics
    else:
        n_t, x_t = _arm(payload, "treatment")
        n_c, x_c = _arm(payload, "control")
        diagnostics = {"analysisPopulation": "intention_to_treat", "inputGrain": "arm_totals", "outcomeCoverageCheck": "requires_source"}
    issue = _population_checks(payload, diagnostics, n_t, n_c)
    if issue:
        return _not_estimable(issue, diagnostics=diagnostics)

    treatment, control = x_t / n_t, x_c / n_c
    delta = treatment - control
    interval = tuple(float(x) for x in confint_proportions_2indep(x_t, n_t, x_c, n_c, method="newcomb", compare="diff", alpha=alpha))
    extra = delta * n_t
    result = {
        "estimator": "Newcombe/Wilson — forskel i uafhængige andele",
        "treatmentRate": treatment, "controlRate": control, "riskDifference": delta,
        "incrementalConvertersInTreatment": extra, "relativeLift": delta / control if control else None,
        "relativeLiftReason": None if control else "zero_control_rate",
        "interval": list(interval), "confidence": 1 - alpha, "conclusion": _sign(*interval),
        "treatment": {"n": n_t, "x": x_t}, "control": {"n": n_c, "x": x_c}, "diagnostics": diagnostics,
        "economics": _economics(payload, n_t, n_c, interval, extra),
    }
    if method == "exclusion":
        if payload.get("margin") is None:
            return {**result, **_not_estimable("Eksklusion kræver en præregistreret absolut non-inferiority-margin.")}
        margin = probability(payload["margin"], "Non-inferiority-margin")
        if alpha >= 0.5:
            raise AnalysisError("Alfa skal være under 0,5 for det ensidede interval.")
        lower = float(confint_proportions_2indep(x_t, n_t, x_c, n_c, method="newcomb", compare="diff", alpha=2 * alpha)[0])
        result["nonInferiority"] = {
            "margin": margin, "oneSidedLower": lower, "confidence": 1 - alpha,
            "documented": lower > -margin,
        }
        result["conclusion"] = "noninferior" if lower > -margin else "negative" if interval[1] < -margin else "inconclusive"
        if lower <= -margin:
            result["reason"] = "Prøven dokumenterer ikke non-inferiority ved den præregistrerede margin."
    return result


def _bootstrap(treatment: np.ndarray, control: np.ndarray, count: int, seed: int) -> np.ndarray:
    generator = np.random.default_rng(seed)
    batch_size = max(1, min(128, 500_000 // max(len(treatment), len(control))))
    output = np.empty(count)
    for start in range(0, count, batch_size):
        batch = min(batch_size, count - start)
        treated = generator.choice(treatment, size=(batch, len(treatment)), replace=True).mean(axis=1)
        controlled = generator.choice(control, size=(batch, len(control)), replace=True).mean(axis=1)
        output[start:start + batch] = treated - controlled
    return output


def _revenue(payload: dict, alpha: float, seed: int, method: str) -> dict:
    unit = payload.get("unit", "individual")
    if unit not in {"individual", "user", "session"} or (unit == "session" and method != "landing_ab"):
        raise AnalysisError("Omsætningsbootstrap kræver den individuelle randomiseringsenhed.")
    sample = _collect_units(payload, "revenue")
    n_t, n_c = len(sample.treatment), len(sample.control)
    issue = _population_checks(payload, sample.diagnostics, n_t, n_c)
    if issue or min(n_t, n_c) < 2:
        return _not_estimable(issue or "Bootstrap kræver mindst to udfald i hver gruppe.", diagnostics=sample.diagnostics)
    draws = integer(payload.get("bootstrapDraws", 3000), "Bootstraptræk", 100, 10_000)
    if (n_t + n_c) * draws > 60_000_000:
        raise AnalysisError("Bootstrap overskrider kørselsgrænsen. Vælg færre træk eller analysér en præregistreret afgrænsning.")
    mean_t = float(sample.treatment.mean())
    mean_c = float(sample.control.mean())
    delta = mean_t - mean_c
    interval = tuple(float(x) for x in np.quantile(_bootstrap(sample.treatment, sample.control, draws, seed), [alpha / 2, 1 - alpha / 2]))
    total_delta = n_t * delta
    treatment_fields = payload.get("treatment", {})
    control_fields = payload.get("control", {})
    if not isinstance(treatment_fields, dict) or not isinstance(control_fields, dict):
        raise AnalysisError("Økonomien kræver særskilte værdier for behandling og kontrol.")
    money = _economics({
        **payload,
        "treatment": {**treatment_fields, "revenue": float(sample.treatment.sum())},
        "control": {**control_fields, "revenue": float(sample.control.sum())},
    }, n_t, n_c, interval, None)
    return {
        "estimator": "Stratificeret percentil-bootstrap pr. randomiseret enhed",
        "treatmentMean": mean_t, "controlMean": mean_c, "deltaPerUnit": delta,
        "incrementalRevenueInTreatment": total_delta,
        "interval": list(interval), "confidence": 1 - alpha, "conclusion": _sign(*interval),
        "treatment": {"n": n_t}, "control": {"n": n_c}, "bootstrapDraws": draws, "diagnostics": sample.diagnostics,
        "economics": money, "limitations": ["Observeret udfald på nul repræsenterer en enhed uden køb. Manglende udfald afviser analysen."],
    }


def _cluster(payload: dict, alpha: float, seed: int) -> dict:
    if payload.get("unit", "geo_cluster") not in {"geo_cluster", "cluster"}:
        raise AnalysisError("Geoanalysen skal bruge hver randomiseret klynge som én enhed.")
    sample = _collect_units(payload, _outcome(payload, "cluster"), cluster=True)
    n_t, n_c = len(sample.treatment), len(sample.control)
    issue = _population_checks(payload, sample.diagnostics, n_t, n_c)
    if issue or min(n_t, n_c) < 2:
        return _not_estimable(issue or "Randomiseringsanalysen kræver mindst to klynger pr. gruppe.", diagnostics=sample.diagnostics)
    if n_t + n_c > 1000:
        raise AnalysisError("Randomiseringstesten understøtter højst 1.000 klynger pr. forsøg.")
    values = np.r_[sample.treatment, sample.control]
    total = values.sum()
    treated_mean, control_mean = float(sample.treatment.mean()), float(sample.control.mean())
    observed = treated_mean - control_mean
    permutations = comb(len(values), n_t)
    exact = permutations <= 20_000
    count = permutations if exact else integer(payload.get("permutationDraws", 9999), "Permutationstræk", 99, 20_000)
    generator = np.random.default_rng(seed)
    allocations = combinations(range(len(values)), n_t) if exact else (
        generator.choice(len(values), size=n_t, replace=False) for _ in range(count)
    )
    extreme = 0
    for assignment in allocations:
        sum_t = float(values[np.asarray(assignment)].sum())
        difference = sum_t / n_t - (total - sum_t) / n_c
        extreme += abs(difference) >= abs(observed) - 1e-12
    p_value = extreme / count if exact else (extreme + 1) / (count + 1)
    interval = [float(x) for x in np.quantile(_bootstrap(sample.treatment, sample.control, 3000, seed + 1), [alpha / 2, 1 - alpha / 2])]
    return {
        "estimator": "Klyngevægtet differens med tosidet randomiseringstest",
        "conclusion": ("positive" if observed > 0 else "negative") if p_value < alpha else "inconclusive",
        "deltaPerCluster": observed, "treatmentMean": treated_mean, "controlMean": control_mean,
        "pValue": p_value, "interval": interval, "intervalMethod": "Eksplorativ percentil-bootstrap af klynger",
        "treatmentClusters": n_t, "controlClusters": n_c, "exactTest": exact, "permutations": count,
        "diagnostics": sample.diagnostics,
        "limitations": ["Hver klynge vægter ens. Ved få klynger har testen begrænset opløsning; bootstrapintervallet er eksplorativt."],
    }


def _synthetic_weights(target: np.ndarray, donors: np.ndarray) -> np.ndarray:
    n = donors.shape[1]
    scale = max(float(np.abs(target).mean()), 1)
    centred = donors / scale
    observed = target / scale
    solution = minimize(
        lambda w: np.mean((centred @ w - observed) ** 2),
        np.full(n, 1 / n),
        jac=lambda w: 2 * centred.T @ (centred @ w - observed) / len(observed),
        bounds=[(0.0, 1.0)] * n,
        constraints=[{"type": "eq", "fun": lambda w: np.sum(w) - 1, "jac": lambda w: np.ones(n)}],
        method="SLSQP",
        options={"ftol": 1e-12, "maxiter": 200},
    )
    if not solution.success:
        raise AnalysisError("De syntetiske donorer gav ingen stabil løsning.", "data_not_ready")
    return solution.x


def _matched_geo(payload: dict, alpha: float) -> dict:
    rows = payload.get("rows")
    target = payload.get("targetGeo")
    if not isinstance(rows, list) or len(rows) > 10_000 or not isinstance(target, str):
        raise AnalysisError("Geografisk kontrol kræver et afgrænset geo-/periodepanel og et målområde.")
    boundary = iso_date(payload.get("postStart"), "Interventionsstart")
    series: dict[str, dict] = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("geo"), str):
            raise AnalysisError("Georækker kræver geo, uge og udfald.")
        geo = row["geo"]
        when = iso_date(row.get("week"), "Uge")
        if when in series.setdefault(geo, {}):
            raise AnalysisError("En geografi må kun have én række pr. uge.")
        series[geo][when] = numeric(row.get("outcome"), "Geografisk udfald")
    donors = sorted(set(series) - {target})
    if target not in series or len(donors) < 2 or len(donors) > 30:
        return _not_estimable("Et komplet behandlet område og 2 til 30 donorområder er nødvendige.")
    weeks = sorted(series[target])
    if any(set(series[geo]) != set(weeks) for geo in donors):
        return _not_estimable("Alle donorområder skal dække de samme datoer som det behandlede område.")
    if any((b - a).days != 7 for a, b in zip(weeks, weeks[1:])):
        return _not_estimable("Præ- og postserierne skal bestå af sammenhængende uger.")
    n_pre = sum(when < boundary for when in weeks)
    if n_pre < 8 or len(weeks) - n_pre < 2 or boundary not in weeks:
        return _not_estimable("Der kræves mindst otte præuger, to postuger og en registreret interventionsuge.")
    names = [target, *donors]
    values = np.array([[series[geo][week] for geo in names] for week in weeks])

    def fit(index: int, donor_indices: list[int]) -> tuple[np.ndarray, np.ndarray, float, float]:
        donors_here = values[:, donor_indices]
        observed = values[:, index]
        weights = _synthetic_weights(observed[:n_pre], donors_here[:n_pre])
        errors = observed - donors_here @ weights
        pre_error = float(np.sqrt(np.mean(errors[:n_pre]**2)))
        post_error = float(np.sqrt(np.mean(errors[n_pre:]**2)))
        return weights, errors, pre_error, post_error

    donor_indices = list(range(1, len(names)))
    weights, errors, pre_rmse, post_rmse = fit(0, donor_indices)
    baseline_mean = max(float(np.abs(values[:n_pre, 0]).mean()), 1e-10)
    fit_limit = numeric(payload.get("maxPreRelativeRmse", 0.15), "Maksimal relativ præperiodefejl")
    if not 0 < fit_limit < 1:
        raise AnalysisError("Grænsen for relativ præperiodefejl skal ligge mellem nul og én.")
    if pre_rmse / baseline_mean > fit_limit:
        return _not_estimable("Syntetisk kontrol reproducerer ikke præperioden inden for den valgte fejlgrænse.", preRmse=pre_rmse, preRelativeRmse=pre_rmse / baseline_mean)
    placebo_ratios = {}
    placebo_excluded = []
    rmse_floor = baseline_mean * 1e-8
    observed_ratio = post_rmse / max(pre_rmse, rmse_floor)
    for i in donor_indices:
        others = [j for j in donor_indices if j != i]
        _, _, before, after = fit(i, others)
        donor_mean = max(float(np.abs(values[:n_pre, i]).mean()), 1e-10)
        if before / donor_mean > fit_limit:
            placebo_excluded.append(names[i])
            continue
        placebo_ratios[names[i]] = after / max(before, donor_mean * 1e-8)
    p_value = (1 + sum(v >= observed_ratio for v in placebo_ratios.values())) / (len(placebo_ratios) + 1)
    sensitivity = {}
    for i in donor_indices:
        _, left_out_errors, _, _ = fit(0, [j for j in donor_indices if j != i])
        sensitivity[names[i]] = float(left_out_errors[n_pre:].sum())
    effect = float(errors[n_pre:].sum())
    consistent = all(v * effect > 0 for v in sensitivity.values())
    conclusion = ("positive" if effect > 0 else "negative") if consistent and p_value < alpha else "inconclusive"
    return {
        "estimator": "Syntetisk kontrol med ikke-negative vægte, præperiodetilpasning og geografisk placebo",
        "conclusion": conclusion, "causality": "conditional_observational",
        "incrementalOutcome": effect, "interval": None,
        "placeboPValue": p_value, "preWeeks": n_pre, "postWeeks": len(weeks) - n_pre,
        "donorWeights": dict(zip(donors, map(float, weights))), "preRmse": pre_rmse, "postRmse": post_rmse,
        "placeboRatios": placebo_ratios, "placeboExcludedForPoorPreFit": placebo_excluded, "leaveOneDonorOut": sensitivity,
        "limitations": ["Estimater afhænger af sammenlignelige donorområder uden intervention eller spillover.", "Placeborangen er en følsomhedskontrol og ikke et almindeligt konfidensinterval."],
    }


def _before_after(payload: dict) -> dict:
    values = []
    for name in ("before", "after"):
        period = payload.get(name)
        if not isinstance(period, list) or not period or len(period) > MAX_UNIT_ROWS:
            return _not_estimable("Begge perioder skal indeholde observerede værdier.", causality="descriptive")
        values.append([numeric(item, "Observeret udfald") for item in period])
    before, after = values
    baseline = float(np.mean(before))
    current = float(np.mean(after))
    delta = current - baseline
    return {
        "estimator": "Beskrivende forskel mellem observerede periodemidler", "conclusion": "inconclusive",
        "causality": "descriptive", "beforeMean": baseline, "afterMean": current,
        "absoluteChange": delta, "relativeChange": delta / baseline if baseline else None,
        "beforeN": len(before), "afterN": len(after), "interval": None,
        "limitations": ["Beskrivende ændring. Sæson, efterspørgsel og andre samtidige ændringer kan forklare forskellen."],
    }


def _platform(payload: dict) -> dict:
    study = payload.get("study")
    required = ("provider", "estimator", "definition", "unit", "window", "source")
    if not isinstance(study, dict) or any(not isinstance(study.get(key), str) or not study[key].strip() for key in required):
        return _not_estimable("Platformstudiet skal dokumentere leverandør, estimator, enhed, vindue, definition og kilde.")
    interval = study.get("interval")
    if not isinstance(interval, list) or len(interval) != 2:
        return _not_estimable("Platformstudiet mangler leverandørens resultatinterval.")
    lower, upper = (numeric(value, "Rapporteret interval") for value in interval)
    estimate = numeric(study.get("estimate"), "Rapporteret estimat")
    if not lower <= estimate <= upper:
        raise AnalysisError("Leverandørens estimat skal ligge i det rapporterede interval.")
    return {
        "conclusion": _sign(lower, upper), "estimator": study["estimator"],
        "causality": "provider_design", "interval": [lower, upper], "providerStudy": study,
        "limitations": ["Resultatet følger platformens rapporterede population, estimator og vindue."],
    }


def _guardrails(payload: dict) -> list[dict]:
    guardrails = payload.get("guardrails", [])
    if not isinstance(guardrails, list) or len(guardrails) > 30 or any(not isinstance(row, dict) for row in guardrails):
        raise AnalysisError("Guardrails skal angives som en liste med mål og grænser.")
    results = []
    for row in guardrails:
        if not isinstance(row.get("name"), str):
            raise AnalysisError("En guardrail skal have et navn.")
        minimum = numeric(row["min"], row["name"]) if "min" in row else None
        maximum = numeric(row["max"], row["name"]) if "max" in row else None
        if minimum is None and maximum is None or minimum is not None and maximum is not None and minimum > maximum:
            raise AnalysisError("En guardrail kræver en gyldig minimums- eller maksimumsgrænse.")
        value = numeric(row["observed"], row["name"]) if row.get("observed") is not None else None
        passed = value is not None and (minimum is None or value >= minimum) and (maximum is None or value <= maximum)
        results.append({"name": row["name"], "observed": value, "min": minimum, "max": maximum, "status": "unknown" if value is None else "passed" if passed else "failed"})
    return results


def analyse(payload: dict) -> dict:
    method, alpha, seed = _options(payload)
    as_of = utc_time(payload["asOf"], "Analysetidspunkt") if "asOf" in payload else datetime.now(UTC)
    maturity = utc_time(payload["maturesAt"], "Modningstidspunkt") if "maturesAt" in payload else None
    if maturity and as_of < maturity:
        result = _not_estimable("Det præregistrerede observationsvindue er endnu ikke modnet.", status="awaiting_maturation")
    elif method in {"binary", "exclusion"}:
        result = _binary(payload, alpha, method)
    elif method == "landing_ab":
        result = _binary(payload, alpha, method) if _outcome(payload, method) == "binary" else _revenue(payload, alpha, seed, method)
        result["causality"] = "landing_variant_only"
    elif method == "revenue":
        _outcome(payload, method)
        result = _revenue(payload, alpha, seed, method)
    elif method == "cluster":
        result = _cluster(payload, alpha, seed)
    elif method == "matched_geo":
        result = _matched_geo(payload, alpha)
    elif method == "before_after":
        result = _before_after(payload)
    else:
        result = _platform(payload)
    return {
        "method": method, "alpha": alpha,
        "analysisStatus": "exploratory" if payload.get("amendedAfterRegistration") else "preregistered" if payload.get("preregistration") else "unregistered",
        "guardrails": _guardrails(payload),
        "provenance": {"schemaVersion": "1.0", "inputChecksum": checksum(payload), "codeVersion": code_version(), "seed": seed},
        **result,
    }
