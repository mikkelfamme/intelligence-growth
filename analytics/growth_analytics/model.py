from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from datetime import date
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from uuid import UUID, uuid4

import numpy as np
import pandas as pd

from .common import AnalysisError, checksum, code_version, file_checksum, write_json
from .datasets import (
    Dataset, ModelPolicy, ModelSpecification, TrialEvidence, audit, locked_data, resolve_dataset, validate_schema,
)


ENGINE = "google-meridian"
ARTIFACT_SCHEMA = "1.0"
MODEL_FILES = {"data.json", "posterior.nc", "result.json"}
ALLOWED_DIAGNOSTIC_MODES = {"demo", "test", "development"}


def setup_cpu() -> None:
    os.environ.setdefault("CUDA_VISIBLE_DEVICES", "-1")
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
    os.environ.setdefault("TF_NUM_INTRAOP_THREADS", "2")
    os.environ.setdefault("TF_NUM_INTEROP_THREADS", "2")
    os.environ.setdefault("OMP_NUM_THREADS", "2")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")


def _model_provenance(scope: dict, specification: dict, profile: str) -> dict:
    return {
        "schemaVersion": ARTIFACT_SCHEMA, "codeVersion": code_version(),
        "engine": ENGINE, "engineVersion": version(ENGINE),
        "inputChecksum": scope["inputChecksum"], "seed": specification["seed"],
        "profile": profile,
    }


def model_audit(payload: dict) -> dict:
    policy = validate_schema(ModelPolicy, payload.get("policy", {}), "Modelpolitik")
    spec = validate_schema(ModelSpecification, payload.get("specification", {}), "Modelspecifikation")
    dataset = resolve_dataset(payload)
    _check_evidence_mode(dataset)
    return audit(dataset, policy, spec)


def _check_evidence_mode(dataset: Dataset | None) -> None:
    if dataset and dataset.evidenceMode == "synthetic" and os.environ.get("APP_MODE") == "production":
        raise AnalysisError("Syntetiske modeldata kan kun bruges i et særskilt test- eller demomiljø.", "missing_scope")


def _compact_specification(spec: ModelSpecification, weeks: int, profile: str) -> ModelSpecification:
    if profile == "standard":
        if weeks - spec.holdoutWeeks < max(spec.knots + 4, 8):
            raise AnalysisError("Der skal være mindst otte træningsuger efter holdout; forkort observationsvinduet.")
        return spec
    return spec.model_copy(update={
        "holdoutWeeks": min(spec.holdoutWeeks, max(2, weeks // 8)),
        "maxLag": min(spec.maxLag, 4),
        "knots": min(spec.knots, 3),
    })


def _frame(dataset: Dataset) -> tuple[pd.DataFrame, list[str], list[str], list[str]]:
    media_cols = [f"media_{n}" for n in range(len(dataset.channels))]
    spend_cols = [f"spend_{n}" for n in range(len(dataset.channels))]
    control_cols = [f"control_{n}" for n in range(len(dataset.controls))]
    rows = []
    for row in dataset.rows:
        values = {
            "time": row.week.isoformat(), "geo": row.geo, "kpi": row.kpi,
            "population": row.population,
            **dict(zip(media_cols, (row.media[key] for key in dataset.channels))),
            **dict(zip(spend_cols, (row.spend[key] for key in dataset.channels))),
            **dict(zip(control_cols, (row.controls[key] for key in dataset.controls))),
        }
        if row.revenuePerKpi is not None and dataset.kpiType == "count":
            values["revenue_per_kpi"] = row.revenuePerKpi
        rows.append(values)
    data = pd.DataFrame(rows).sort_values(["geo", "time"]).reset_index(drop=True)
    return data, media_cols, spend_cols, control_cols


def construct_model(dataset: Dataset, configuration: ModelSpecification, inference_data=None, roi_shift=0.0):
    setup_cpu()
    from tensorflow_probability import distributions as tfd
    from meridian.data.load import CoordToColumns, DataFrameDataLoader
    from meridian.model.model import Meridian
    from meridian.model.prior_distribution import PriorDistribution
    from meridian.model.spec import ModelSpec

    df, media_cols, spend_cols, control_cols = _frame(dataset)
    times = sorted(df.time.unique().tolist())
    geos = sorted(df.geo.unique().tolist())
    exclusions = {item.week.isoformat() for item in dataset.annotations if item.handling == "excluded"}
    held_times = set(times[-configuration.holdoutWeeks:]) | exclusions
    mask = np.array([time in held_times for time in times], dtype=bool)
    if np.count_nonzero(~mask) < max(configuration.knots + 4, 8):
        raise AnalysisError("Modelkonfigurationen udelukker for mange uger til fit.")
    if len(geos) > 1:
        mask = np.tile(mask, (len(geos), 1))
    coordinates = CoordToColumns(
        media=media_cols, media_spend=spend_cols, controls=control_cols or None,
        revenue_per_kpi="revenue_per_kpi" if "revenue_per_kpi" in df else None,
    )
    data = DataFrameDataLoader(
        df, coordinates, kpi_type="revenue" if dataset.kpiType == "revenue" else "non-revenue",
        media_to_channel=dict(zip(media_cols, dataset.channels)),
        media_spend_to_channel=dict(zip(spend_cols, dataset.channels)),
    ).load()
    use_roi = dataset.kpiType == "revenue" or coordinates.revenue_per_kpi is not None
    if use_roi:
        prior_effect = {"roi_m": tfd.LogNormal(configuration.roiLogMean + roi_shift, configuration.roiLogSd, name="roi_m")}
    else:
        prior_effect = {"beta_m": tfd.HalfNormal(float(np.exp(roi_shift)), name="beta_m")}
    prior = PriorDistribution(
        alpha_m=tfd.Beta(*configuration.adstockAlpha, name="alpha_m"),
        ec_m=tfd.TruncatedNormal(configuration.midpoint, configuration.midpoint * 0.5, 0.05, 30.0, name="ec_m"),
        slope_m=tfd.Deterministic(configuration.hillSlope, name="slope_m"),
        **prior_effect,
    )
    spec = ModelSpec(
        prior=prior, max_lag=configuration.maxLag, knots=configuration.knots, holdout_id=mask,
        hill_before_adstock=configuration.hillBeforeAdstock, adstock_decay_spec=configuration.adstock,
        media_prior_type="roi" if use_roi else "coefficient",
    )
    return Meridian(input_data=data, model_spec=spec, inference_data=inference_data)


def _sample(model, seed: int, profile: str, sensitivity=False) -> dict:
    if profile == "smoke":
        settings = {"n_chains": 2, "n_adapt": 100, "n_burnin": 40, "n_keep": 32, "max_tree_depth": 6}
    elif sensitivity:
        settings = {"n_chains": 4, "n_adapt": 240, "n_burnin": 120, "n_keep": 240, "max_tree_depth": 8}
    else:
        settings = {"n_chains": 4, "n_adapt": 400, "n_burnin": 200, "n_keep": 500, "max_tree_depth": 9}
    model.sample_prior(48, seed=seed + 1)
    model.sample_posterior(**settings, seed=seed, parallel_iterations=2)
    return settings


def interval(draws: np.ndarray, level: float = 0.90) -> dict:
    if not len(draws) or not np.isfinite(draws).all():
        return {"estimate": None, "lower": None, "upper": None, "level": level}
    flank = (1 - level) / 2
    lower, median, upper = np.quantile(draws, [flank, 0.5, 1 - flank])
    return {"estimate": float(median), "lower": float(lower), "upper": float(upper), "level": level}


def _has_revenue(dataset: Dataset) -> bool:
    return dataset.kpiType == "revenue" or bool(dataset.rows and all(row.revenuePerKpi is not None for row in dataset.rows))


def _channel_outcomes(model, dataset: Dataset) -> tuple[np.ndarray, np.ndarray]:
    from meridian.analysis.analyzer import Analyzer

    engine = Analyzer(model)
    use_kpi = not _has_revenue(dataset)
    draws = np.asarray(engine.incremental_outcome(
        use_posterior=True, use_kpi=use_kpi, include_non_paid_channels=False, batch_size=64,
    ))
    prior = np.asarray(engine.incremental_outcome(
        use_posterior=False, use_kpi=use_kpi, include_non_paid_channels=False, batch_size=64,
    ))
    return draws.reshape(-1, len(dataset.channels)), prior.reshape(-1, len(dataset.channels))


def _residuals(model, dataset: Dataset) -> tuple[dict, list[dict]]:
    from meridian.analysis.analyzer import Analyzer

    engine = Analyzer(model)
    use_kpi = not _has_revenue(dataset)
    expected = np.asarray(engine.expected_outcome(use_kpi=use_kpi, aggregate_geos=False, aggregate_times=False, batch_size=64)).mean(axis=(0, 1))
    actual = np.asarray(model.kpi)
    if dataset.kpiType == "count" and not use_kpi:
        actual = actual * np.asarray(model.revenue_per_kpi)
    all_times = model.input_data.time.values.tolist()
    geographies = model.input_data.geo.values.tolist()
    mask = np.asarray(model.model_spec.holdout_id)
    if mask.ndim == 1:
        mask = mask[None, :]
    errors = actual - expected

    def summary(scope_mask):
        y = actual[scope_mask]
        residual = errors[scope_mask]
        return {
            "n": int(y.size),
            "wmape": float(np.abs(residual).sum() / np.abs(y).sum()) if y.size and np.abs(y).sum() else None,
            "rmse": float(np.sqrt(np.mean(residual**2))) if y.size else None,
            "meanResidual": float(residual.mean()) if y.size else None,
        }

    train, test = summary(~mask), summary(mask)
    slices = []
    for index, week in enumerate(all_times):
        slices.append({
            "week": str(week), "observed": float(actual[:, index].sum()),
            "fitted": float(expected[:, index].sum()), "residual": float(errors[:, index].sum()),
            "holdout": bool(mask[:, index].any()),
        })
    residual_by_geo = []
    for index, geo in enumerate(geographies):
        error = errors[index]
        correlation = None
        if error.size >= 4 and float(np.std(error[:-1])) > 0 and float(np.std(error[1:])) > 0:
            correlation = float(np.corrcoef(error[:-1], error[1:])[0, 1])
        residual_by_geo.append({"geo": str(geo), "lagOneCorrelation": correlation})
    score = engine.predictive_accuracy(use_kpi=use_kpi, batch_size=64)
    native = []
    for metric in score.metric.values.tolist():
        for granularity in score.geo_granularity.values.tolist():
            for split in score.evaluation_set.values.tolist():
                value = float(score["value"].sel(metric=metric, geo_granularity=granularity, evaluation_set=split).values)
                native.append({"metric": str(metric), "grain": str(granularity), "set": str(split), "value": value if np.isfinite(value) else None})
    return {
        "train": train, "holdout": test, "residualAutocorrelation": residual_by_geo,
        "nativePredictiveAccuracy": native,
    }, slices


def _chain_diagnostics(model) -> dict:
    import arviz as az
    from meridian.analysis.analyzer import Analyzer

    draws = model.inference_data.posterior
    convergence = Analyzer(model).get_rhat()
    effective_size = az.ess(model.inference_data, method="bulk")
    details = []
    for parameter, data in draws.data_vars.items():
        values = np.asarray(data)
        if not values.size or np.all(np.ptp(values, axis=(0, 1)) < 1e-9):
            continue
        varying = np.ptp(values, axis=(0, 1)) >= 1e-9
        ratio = np.asarray(convergence[parameter])[varying]
        ess = np.asarray(effective_size[parameter])[varying]
        details.append({
            "parameter": parameter,
            "maxRhat": float(ratio.max()) if np.isfinite(ratio).all() else None,
            "minEss": float(ess.min()) if np.isfinite(ess).all() else None,
        })
    stats = model.inference_data.sample_stats if "sample_stats" in model.inference_data.groups() else None
    divergences = int(np.asarray(stats["diverging"]).sum()) if stats is not None and "diverging" in stats else None
    return {
        "chains": int(draws.sizes["chain"]), "drawsPerChain": int(draws.sizes["draw"]),
        "parameters": details, "divergentTransitions": divergences,
        "maxRhat": max((item["maxRhat"] for item in details if item["maxRhat"] is not None), default=None),
        "minEss": min((item["minEss"] for item in details if item["minEss"] is not None), default=None),
    }


def _trial_comparisons(payload: dict, dataset: Dataset, channels: list[dict]) -> tuple[list[dict], list[str]]:
    values = payload.get("experimentEvidence", [])
    if not isinstance(values, list) or len(values) > 100:
        raise AnalysisError("Eksperimentevidens skal være en liste med højst 100 henvisninger.")
    by_id = {channel["id"]: channel for channel in channels}
    result = []
    warnings = []
    for raw in values:
        item = validate_schema(TrialEvidence, raw, "Eksperimentevidens")
        if item.channel not in by_id or item.roiLower > item.roiUpper:
            raise AnalysisError("Et forsøg mangler en kendt kanal eller har et ugyldigt interval.")
        ref = by_id[item.channel]["roi"]
        if not item.sameDefinition or not ref or ref["lower"] is None:
            relation = "not_comparable"
            warnings.append(f"Forsøg {item.experimentId} kan ikke afstemmes på ROI-definitionen.")
        else:
            relation = "overlap" if item.roiLower <= ref["upper"] and item.roiUpper >= ref["lower"] else "disjoint"
            if relation == "disjoint":
                warnings.append(f"Modellen og forsøget {item.experimentId} har adskilte intervaller for {item.channel}.")
        result.append({**item.model_dump(), "result": relation})
    if not values and dataset.evidenceMode == "production":
        warnings.append("Ingen sammenlignelige eksperimenter er dokumenteret til modelrevisionen.")
    return result, warnings


def _artifact_id(value) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f-]{36}", value):
        raise AnalysisError("Modelartefakten kræver et gyldigt id.")
    try:
        return str(UUID(value))
    except ValueError:
        raise AnalysisError("Modelartefakten kræver et gyldigt id.") from None


def _artifact_path(root: Path, key: str) -> Path:
    base = root.resolve()
    path = base / _artifact_id(key)
    if path.is_symlink() or path.resolve().parent != base:
        raise AnalysisError("Modelartefakten ligger uden for det tilladte område.", "data_not_ready")
    return path


def read_artifact(root: Path, key: str) -> tuple[Path, dict, dict]:
    path = _artifact_path(root, key)
    manifest_path = path / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise AnalysisError("Den gemte modelartefakt mangler. Vælg et afsluttet modeljob eller gendan sikkerhedskopien.", "data_not_ready")
    try:
        manifest = json.loads(manifest_path.read_bytes())
        if (
            not isinstance(manifest, dict) or manifest.get("schemaVersion") != ARTIFACT_SCHEMA
            or manifest.get("id") != key or manifest.get("engine") != ENGINE
            or manifest.get("engineVersion") != version(ENGINE) or set(manifest.get("files", {})) != MODEL_FILES
        ):
            raise ValueError
        for name, digest in manifest["files"].items():
            file = path / name
            if not file.is_file() or file.is_symlink() or file_checksum(file) != digest:
                raise ValueError
        result = json.loads((path / "result.json").read_bytes())
    except (OSError, KeyError, TypeError, ValueError):
        raise AnalysisError("Modelartefakten er ændret, ufuldstændig eller gemt med en anden Meridian-version.", "data_not_ready") from None
    return path, manifest, result


def load_artifact(root: Path, key: str):
    setup_cpu()
    import arviz as az

    path, manifest, result = read_artifact(root, key)
    dataset = validate_schema(Dataset, json.loads((path / "data.json").read_bytes()), "Låst datasæt")
    _check_evidence_mode(dataset)
    if manifest["inputChecksum"] != checksum(locked_data(dataset)) or result["provenance"]["inputChecksum"] != manifest["inputChecksum"]:
        raise AnalysisError("Modelartefaktens checksum passer ikke med dens datasnapshot.", "data_not_ready")
    specification = validate_schema(ModelSpecification, result["specification"], "Gemt modelspecifikation")
    data = az.from_netcdf(path / "posterior.nc")
    return construct_model(dataset, specification, inference_data=data), dataset, specification, result


def model_fit(payload: dict, artifacts: Path) -> dict:
    policy = validate_schema(ModelPolicy, payload.get("policy", {}), "Modelpolitik")
    configuration = validate_schema(ModelSpecification, payload.get("specification", {}), "Modelspecifikation")
    dataset = resolve_dataset(payload)
    _check_evidence_mode(dataset)
    audit_result = audit(dataset, policy, configuration)
    if audit_result["status"] != "ready_to_fit":
        return audit_result
    assert dataset is not None
    profile = payload.get("profile", "smoke" if dataset.evidenceMode == "synthetic" else "standard")
    if profile not in ("smoke", "standard") or profile == "smoke" and dataset.evidenceMode != "synthetic":
        raise AnalysisError("Smokeprofilen kræver syntetiske data; produktionshistorik bruger standardprofilen.")
    specification = _compact_specification(configuration, audit_result["weeks"], profile)
    spec_json = specification.model_dump(mode="json")
    artifact = _artifact_id(payload["artifactId"]) if "artifactId" in payload else str(uuid4())
    request_checksum = checksum({"request": payload, "inputChecksum": audit_result["inputChecksum"]})
    destination = _artifact_path(artifacts, artifact)
    if destination.exists():
        _, old, result = read_artifact(artifacts, artifact)
        if old["requestChecksum"] != request_checksum:
            raise AnalysisError("Modelartefaktens id er allerede brugt til andre input.", "version_conflict")
        return result

    engine = construct_model(dataset, specification)
    sampling = _sample(engine, specification.seed, profile)
    posterior, prior = _channel_outcomes(engine, dataset)
    convergence = _chain_diagnostics(engine)
    predictive, residuals = _residuals(engine, dataset)
    channel_results = []
    for index, channel in enumerate(dataset.channels):
        spend = float(sum(row.spend[channel] for row in dataset.rows))
        channel_results.append({
            "id": channel, "historicalSpend": spend,
            "incrementalOutcome": interval(posterior[:, index]),
            "priorOutcome": interval(prior[:, index]),
            "roi": interval(posterior[:, index] / spend) if spend > 0 and _has_revenue(dataset) else None,
        })

    hard_issues, review_flags = [], list(audit_result["warnings"])
    if convergence["maxRhat"] is None or any(entry["maxRhat"] is None for entry in convergence["parameters"]):
        hard_issues.append("R-hat kunne ikke beregnes for alle varierende modelparametre.")
    elif convergence["maxRhat"] > policy.rhat:
        hard_issues.append(f"Højeste R-hat er {convergence['maxRhat']:.3f}; grænsen er {policy.rhat:.3f}.")
    if convergence["divergentTransitions"] is None:
        hard_issues.append("Motoren leverede ingen information om divergente overgange.")
    elif convergence["divergentTransitions"] > 0:
        hard_issues.append(f"Kæderne har {convergence['divergentTransitions']} divergente overgange.")
    if convergence["minEss"] is None or convergence["minEss"] < policy.minEss:
        hard_issues.append("Effektiv stikprøvestørrelse er under den angivne grænse.")
    if predictive["holdout"]["wmape"] is None or predictive["holdout"]["wmape"] > policy.maxHoldoutWmape:
        hard_issues.append("Det tidsmæssige holdout overskrider fejlgrænsen eller mangler et brugbart udfald.")
    if not np.isfinite(posterior).all():
        hard_issues.append("Posterior træk indeholder invalide resultater.")
    if profile == "smoke":
        review_flags.append("Smokeprofilen verificerer kørslen med korte kæder.")
    for row in predictive["residualAutocorrelation"]:
        if row["lagOneCorrelation"] is not None and abs(row["lagOneCorrelation"]) > 0.30:
            review_flags.append(f"Overskudsvariation i residualerne for {row['geo']} følger et tidsmønster.")

    evidence, evidence_flags = _trial_comparisons(payload, dataset, channel_results)
    review_flags.extend(evidence_flags)
    sensitivity = {"status": "not_run", "reason": "Smokeprofilen har ingen følsomhedsrefit." if profile == "smoke" else "Følsomhedsrefit blev fravalgt i modelspecifikationen."}
    if profile == "standard" and specification.sensitivity:
        alternate = construct_model(dataset, specification, roi_shift=specification.sensitivityLogRoiShift)
        alternate_sampling = _sample(alternate, specification.seed, profile, sensitivity=True)
        alternative_outcome, _ = _channel_outcomes(alternate, dataset)
        alternative_diagnostics = _chain_diagnostics(alternate)
        changes = []
        for index, channel in enumerate(dataset.channels):
            original = float(np.median(posterior[:, index]))
            changed = float(np.median(alternative_outcome[:, index]))
            relative = abs(changed - original) / abs(original) if original else None
            changes.append({"id": channel, "original": original, "alternative": changed, "relativeChange": relative})
            if relative is None or relative > specification.maxSensitivityDelta:
                review_flags.append(f"{channel} er følsom over for den alternative effektprior.")
        if (
            alternative_diagnostics["maxRhat"] is None or alternative_diagnostics["maxRhat"] > policy.rhat
            or alternative_diagnostics["divergentTransitions"] != 0 or (alternative_diagnostics["minEss"] or 0) < policy.minEss
        ):
            review_flags.append("Følsomhedsfit bestod ikke alle kædediagnostiske kontroller.")
        sensitivity = {
            "status": "completed", "priorLocationShift": specification.sensitivityLogRoiShift,
            "channelChanges": changes, "convergence": alternative_diagnostics, "sampling": alternate_sampling,
        }
    elif profile == "standard":
        review_flags.append("Modellen mangler et alternativt fit med ændrede priors.")

    diagnostics = {
        **convergence, **predictive, "residuals": residuals,
        "priorSensitivity": sensitivity, "trialComparison": evidence, "reviewFlags": sorted(set(review_flags)),
        "sampling": sampling, "policy": policy.model_dump(),
    }
    state = "diagnostics_failed" if hard_issues else "review_required" if review_flags else "validated"
    result = {
        **audit_result, "status": state, "issues": hard_issues, "channelResults": channel_results,
        "provenance": _model_provenance(audit_result, spec_json, profile), "specification": spec_json,
        "diagnostics": diagnostics, "modelArtifact": artifact,
        "outcomeUnit": dataset.currency if _has_revenue(dataset) else dataset.kpi,
        "limitations": [
            "Effekten er et modelbetinget estimat i det låste datasæt.",
            "Intervallerne viser posteriorusikkerhed under den valgte modelspecifikation.",
            "Brug modelresultater fra et fit med status validated til almindelige budgetanbefalinger.",
        ],
    }
    artifacts.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".meridian-", dir=artifacts) as directory:
        temp = Path(directory)
        write_json(temp / "data.json", locked_data(dataset))
        engine.inference_data.to_netcdf(temp / "posterior.nc")
        write_json(temp / "result.json", result)
        manifest = {
            "id": artifact, **result["provenance"], "requestChecksum": request_checksum,
            "files": {name: file_checksum(temp / name) for name in sorted(MODEL_FILES)},
        }
        write_json(temp / "manifest.json", manifest)
        try:
            temp.rename(destination)
        except OSError:
            if not destination.exists():
                raise
            _, existing, result = read_artifact(artifacts, artifact)
            if existing["requestChecksum"] != request_checksum:
                raise AnalysisError("Der ligger allerede et modelresultat med samme id og andet input.", "version_conflict") from None
    return result
