from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from math import pi
from typing import Annotated, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints, ValidationError

from .common import AnalysisError, checksum, integer


Label = Annotated[str, StringConstraints(min_length=1, max_length=100, strip_whitespace=True)]
Currency = Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")]
Nonnegative = Annotated[FiniteFloat, Field(ge=0)]
Positive = Annotated[FiniteFloat, Field(gt=0)]
WEEK = timedelta(days=7)


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Annotation(StrictModel):
    week: date
    kind: Literal["tracking_break", "kpi_change", "opening", "closure", "holiday", "weather", "event", "price_change", "capacity", "geo_change", "other"]
    description: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    handling: Literal["excluded", "controlled", "informational", "unresolved"] = "unresolved"


class WeekRow(StrictModel):
    week: date
    geo: Label = "national"
    kpi: Nonnegative | None
    currency: Currency | None = None
    media: dict[Label, Nonnegative | None]
    spend: dict[Label, Nonnegative | None]
    controls: dict[Label, FiniteFloat | None] = Field(default_factory=dict)
    population: Positive = 1
    revenuePerKpi: Nonnegative | None = None
    geoVersion: Label | None = None
    measurementVersion: Label | None = None
    coverage: Literal["complete", "partial", "missing", "stale"] = "complete"


class DatasetMetadata(StrictModel):
    kpi: Label
    kpiType: Literal["revenue", "count"] = "revenue"
    kpiVerified: bool = False
    currency: Currency = "DKK"
    channels: Annotated[list[Label], Field(min_length=1, max_length=24)]
    controls: Annotated[list[Label], Field(max_length=20)] = Field(default_factory=list)
    scope: Literal["national", "geo"] | None = None
    snapshotId: Label | None = None
    sourceRefs: Annotated[list[Label], Field(max_length=30)] = Field(default_factory=list)
    controlRationales: dict[Label, Annotated[str, StringConstraints(min_length=1, max_length=500)]] = Field(default_factory=dict)
    annotations: Annotated[list[Annotation], Field(max_length=500)] = Field(default_factory=list)
    evidenceMode: Literal["synthetic", "production"] = "production"


class Dataset(DatasetMetadata):
    rows: Annotated[list[WeekRow], Field(max_length=60_000)]
    preparationChecksum: Label | None = None
    controlAggregation: dict[Label, Literal["sum", "mean", "max"]] = Field(default_factory=dict)


class DayRow(StrictModel):
    date: date
    geo: Label = "national"
    kpi: Annotated[Decimal, Field(ge=0, le=10**15)] | None
    currency: Currency | None = None
    media: dict[Label, Nonnegative | None]
    spend: dict[Label, Annotated[Decimal, Field(ge=0, le=10**15)] | None]
    controls: dict[Label, FiniteFloat | None] = Field(default_factory=dict)
    population: Positive = 1
    revenuePerKpi: Annotated[Decimal, Field(ge=0, le=10**15)] | None = None
    geoVersion: Label | None = None
    measurementVersion: Label | None = None
    coverage: Literal["complete", "partial", "missing", "stale"] = "complete"


class DailyDataset(DatasetMetadata):
    rows: Annotated[list[DayRow], Field(max_length=100_000)]
    controlAggregation: dict[Label, Literal["sum", "mean", "max"]] = Field(default_factory=dict)


class ModelPolicy(StrictModel):
    nationalWeeks: int = Field(default=156, ge=12, le=520)
    geoWeeks: int = Field(default=104, ge=12, le=520)
    rhat: FiniteFloat = Field(default=1.05, ge=1.001, le=1.5)
    minRelativeVariation: FiniteFloat = Field(default=0.05, ge=0, le=1)
    maxCorrelation: FiniteFloat = Field(default=0.96, ge=0.5, lt=1)
    maxHoldoutWmape: FiniteFloat = Field(default=0.25, gt=0, le=1)
    minEss: int = Field(default=100, ge=4, le=4000)


class ModelSpecification(StrictModel):
    seed: int = Field(default=2701, ge=1, le=2**31 - 2)
    maxLag: int = Field(default=4, ge=0, le=16)
    knots: int = Field(default=4, ge=1, le=12)
    holdoutWeeks: int = Field(default=12, ge=2, le=52)
    hillBeforeAdstock: bool = False
    adstock: Literal["geometric", "binomial"] = "geometric"
    hillSlope: FiniteFloat = Field(default=1, gt=0, le=4)
    midpoint: Positive = 0.8
    adstockAlpha: tuple[Positive, Positive] = (2, 3)
    roiLogMean: FiniteFloat = 0.2
    roiLogSd: Positive = 0.65
    sensitivity: bool = True
    sensitivityLogRoiShift: FiniteFloat = Field(default=0.30, ge=0.05, le=2)
    maxSensitivityDelta: FiniteFloat = Field(default=0.30, gt=0, le=2)


class TrialEvidence(StrictModel):
    channel: Label
    experimentId: Label
    roiLower: FiniteFloat
    roiUpper: FiniteFloat
    sameDefinition: bool = False


def validate_schema(schema, value, label):
    try:
        return schema.model_validate(value)
    except ValidationError as error:
        fields = []
        for entry in error.errors(include_url=False, include_context=False, include_input=False)[:6]:
            location = ".".join(map(str, entry["loc"])) or label
            fields.append(f"{location} ({entry['type']})")
        raise AnalysisError(f"{label} har ugyldige felter. " + ", ".join(fields)) from None


def synthetic_dataset(weeks: int = 156, geography: bool = False, seed: int = 2701) -> Dataset:
    generator = np.random.default_rng(seed)
    channels = ["search", "social", "streaming", "outdoor"]
    controls = ["temperature", "holiday"]
    geographies = ["hovedstaden", "sjælland", "fyn"] if geography else ["national"]
    current = date(2026, 11, 16) - (weeks - 1) * WEEK
    rows: list[WeekRow] = []
    for geo_index, geo in enumerate(geographies):
        geo_factor = [1, 0.62, 0.38][geo_index]
        carry = np.zeros(len(channels))
        alphas = np.array([0.2, 0.35, 0.47, 0.30])
        for index in range(weeks):
            seasonal = np.sin(2 * pi * (index - 16) / 52)
            temperature = round(11 + 8 * seasonal + generator.normal(0, 2), 2)
            holiday = int((index + 17) % 52 in {7, 13, 14, 26, 27, 28, 29, 42, 51})
            underlying = generator.lognormal(mean=0, sigma=0.45, size=len(channels))
            pulse = np.array([1.10 if (index % p == 0) else 1.0 for p in (2, 3, 5, 7)])
            spend = np.round(np.array([13500, 10100, 8300, 5700]) * geo_factor * (0.75 * underlying + 0.25 * pulse), 2)
            cpm = np.array([115, 74, 156, 55]) * (1 + generator.uniform(-0.10, 0.10, size=len(channels)))
            impressions = np.round(1000 * spend / cpm)
            reference_media = np.array([120000, 130000, 56000, 98000])
            response_input = impressions / (reference_media * geo_factor)
            carry = alphas * carry + (1 - alphas) * response_input
            incremental = np.array([76000, 45000, 30000, 21000]) @ (carry / (carry + np.array([0.7, 0.9, 0.8, 1.1])))
            net = geo_factor * (170000 + 4100 * temperature + 16200 * holiday + incremental + generator.normal(0, 1700))
            rows.append(WeekRow(
                week=current + index * WEEK, geo=geo, kpi=round(float(net), 2), currency="DKK",
                media=dict(zip(channels, map(float, impressions))), spend=dict(zip(channels, map(float, spend))),
                controls={"temperature": temperature, "holiday": holiday},
                population=round(1_200_000 * geo_factor), geoVersion="fixture-1", measurementVersion="fixture-1",
            ))
    return Dataset(
        kpi="net_revenue", kpiVerified=True, rows=rows, channels=channels, controls=controls,
        scope="geo" if geography else "national", evidenceMode="synthetic",
        snapshotId=f"fixture-v1-{'geo' if geography else 'national'}-{weeks}-{seed}",
        sourceRefs=["syntetisk-medie-tidsserie-v1", "syntetisk-ordresystem-v1"],
        controlRationales={
            "temperature": "I generatoren påvirker vejret efterspørgslen uafhængigt af medieeksponering.",
            "holiday": "Ferier er forudbestemte i generatoren og påvirker den underliggende efterspørgsel.",
        },
    )


def build_weekly(daily: DailyDataset) -> Dataset:
    if set(daily.controls) != set(daily.controlAggregation):
        raise AnalysisError("Hver kontrolvariabel i dagsdata kræver en ugentlig aggregeringsregel.")
    keys = {(row.geo, row.date) for row in daily.rows}
    if len(keys) != len(daily.rows):
        raise AnalysisError("Dagsdata har dubletter på dato og geografisk niveau.")
    if any(row.currency not in (None, daily.currency) for row in daily.rows):
        raise AnalysisError("Dagsdata kræver samme verificerede valuta inden aggregering.")
    grouped = defaultdict(list)
    for row in daily.rows:
        if set(row.media) - set(daily.channels) or set(row.spend) - set(daily.channels) or set(row.controls) - set(daily.controls):
            raise AnalysisError("Dagsdata indeholder medier eller kontroller uden en registreret definition.")
        monday = row.date - timedelta(days=row.date.weekday())
        grouped[(row.geo, monday)].append(row)

    rows = []
    for (geo, monday), values in grouped.items():
        complete = len(values) == 7 and all(row.coverage == "complete" for row in values)
        kpi = sum(row.kpi for row in values) if complete and all(row.kpi is not None for row in values) else None

        def partition(field, name):
            return [getattr(row, field).get(name) for row in values]

        def aggregate(measurements, operator):
            if not complete or any(value is None for value in measurements):
                return None
            if operator == "max":
                return max(measurements)
            if operator == "mean":
                return sum(measurements) / len(measurements)
            return sum(measurements)

        rate = None
        if daily.kpiType == "count" and kpi is not None and all(row.revenuePerKpi is not None for row in values):
            rate = sum(row.kpi * row.revenuePerKpi for row in values) / kpi if kpi > 0 else sum(row.revenuePerKpi for row in values) / len(values)
        geography_versions = {row.geoVersion for row in values}
        definition_versions = {row.measurementVersion for row in values}
        if len(geography_versions) > 1 or len(definition_versions) > 1:
            raise AnalysisError("Geografien eller måledefinitionen skifter midt i en uge. Harmoniser dagsdata først.")
        population = {row.population for row in values}
        if len(population) > 1:
            raise AnalysisError("Befolkningstal skal beskrive én harmoniseret geografi inden aggregering.")
        rows.append(WeekRow(
            week=monday, geo=geo, kpi=kpi, currency=daily.currency,
            media={key: aggregate(partition("media", key), "sum") for key in daily.channels},
            spend={key: aggregate(partition("spend", key), "sum") for key in daily.channels},
            controls={key: aggregate(partition("controls", key), op) for key, op in daily.controlAggregation.items()},
            population=next(iter(population)), geoVersion=next(iter(geography_versions)), measurementVersion=next(iter(definition_versions)),
            revenuePerKpi=rate, coverage="complete" if complete else "partial",
        ))
    source = daily.model_dump(mode="json", exclude_none=True)
    source["rows"] = sorted(source["rows"], key=lambda row: (row["geo"], row["date"]))
    meta = daily.model_dump(exclude={"rows"})
    return Dataset(**meta, rows=rows, preparationChecksum=checksum(source))


def resolve_dataset(payload: dict) -> Dataset | None:
    fixture = payload.get("fixture")
    data = payload.get("dataset")
    daily = payload.get("dailyDataset")
    if sum(item is not None for item in (fixture, data, daily)) > 1:
        raise AnalysisError("Vælg ét låst dags-/ugedatasæt eller den syntetiske fixture.")
    if fixture is not None:
        if fixture not in ("national", "geo", "short"):
            raise AnalysisError("Ukendt syntetisk datasæt.")
        weeks = integer(payload.get("fixtureWeeks", {"national": 156, "geo": 104, "short": 8}[fixture]), "Fixtureuger", 3, 520)
        return synthetic_dataset(weeks, geography=fixture == "geo")
    if daily is not None:
        return build_weekly(validate_schema(DailyDataset, daily, "Dagsdatasættet"))
    if data is None:
        return None
    return validate_schema(Dataset, data, "Datasættet")


def locked_data(dataset: Dataset) -> dict:
    data = dataset.model_dump(mode="json", exclude_none=True)
    if not data.get("controlAggregation"):
        data.pop("controlAggregation", None)
    data["rows"] = sorted(data["rows"], key=lambda row: (row["geo"], row["week"]))
    return data


def _longest_weekly_run(dates: list[date]) -> int:
    longest = 0
    run = 0
    last = None
    for when in dates:
        run = run + 1 if last is not None and when - last == WEEK else 1
        last = when
        longest = max(longest, run)
    return longest


def audit(dataset: Dataset | None, policy: ModelPolicy, specification: ModelSpecification) -> dict:
    if dataset is None:
        return {"status": "not_connected", "issues": ["Vælg et låst, sammenhængende datasæt."], "warnings": [], "weeks": 0, "channelResults": None}
    issues = []
    warnings = []
    rows = dataset.rows
    dates = sorted({row.week for row in rows})
    geographies = sorted({row.geo for row in rows})
    geo_level = (dataset.scope == "geo") if dataset.scope else len(geographies) > 1
    minimum = policy.geoWeeks if geo_level else policy.nationalWeeks
    by_week: dict[date, list[WeekRow]] = defaultdict(list)
    for row in rows:
        by_week[row.week].append(row)

    keys = {(row.geo, row.week) for row in rows}
    if len(keys) != len(rows):
        issues.append("Datasættet har gentagne rækker på uge og geografi.")
    if len(dataset.channels) != len(set(dataset.channels)) or len(dataset.controls) != len(set(dataset.controls)):
        issues.append("Kanal- og kontrolnavne skal være entydige.")
    if geo_level and len(geographies) < 2 and rows or not geo_level and len(geographies) > 1:
        issues.append("Geografierne matcher ikke det valgte geografiske modelniveau.")
    if len(geographies) > 100:
        issues.append("Der kan trænes højst 100 geografier pr. model.")
    if any(when.weekday() != 0 for when in dates):
        issues.append("Uger skal være defineret med mandag som fælles start.")
    if any(row.currency not in (None, dataset.currency) for row in rows):
        issues.append("Modellen kræver én valuta eller en dokumenteret forudgående omregning.")
    if not dataset.kpiVerified:
        issues.append("Forretnings-KPI mangler en verificeret definition.")
    if dataset.evidenceMode == "production" and (not dataset.snapshotId or not dataset.sourceRefs):
        issues.append("Produktionsdata kræver kildehenvisninger og id for det låste snapshot.")
    if set(dataset.controls) - set(dataset.controlRationales):
        warnings.append("Nogle kontrolvariable mangler en dokumenteret årsagsantagelse.")
    if rows and any(row.coverage != "complete" for row in rows):
        issues.append("Rækker med ufuldstændig eller forældet kildedækning indgår i datasættet.")
    missing_rows = sorted(
        (f"{row.geo} / {row.week}" for row in rows if
         row.kpi is None or any(row.media.get(channel) is None or row.spend.get(channel) is None for channel in dataset.channels)
         or any(row.controls.get(name) is None for name in dataset.controls)),
    )
    extra_fields = any(
        set(row.media) - set(dataset.channels) or set(row.spend) - set(dataset.channels) or set(row.controls) - set(dataset.controls)
        for row in rows
    )
    if extra_fields:
        issues.append("Der findes medier eller kontroller uden en definition i datasættet.")
    if missing_rows:
        issues.append(f"{len(missing_rows)} rækker mangler KPI, medieforbrug, eksponering eller en kontrolvariabel.")

    complete_weeks = sorted(when for when, week_rows in by_week.items() if {row.geo for row in week_rows} == set(geographies))
    longest = _longest_weekly_run(complete_weeks)
    if dates and longest < len(dates):
        issues.append("Ugekalenderen har huller eller manglende geografier.")
    if rows and len({row.geoVersion for row in rows}) > 1:
        issues.append("Geografidefinitionen skifter i perioden. Harmoniser data før træning.")
    measurement_change = len({row.measurementVersion for row in rows}) > 1
    breaks = [item for item in dataset.annotations if item.kind == "tracking_break"]
    unresolved = [item for item in dataset.annotations if item.handling == "unresolved" and item.kind != "other"]
    if (measurement_change and not breaks) or any(item.handling == "unresolved" for item in breaks):
        issues.append("Målebrud skal annoteres og håndteres, før modellen køres.")
    if unresolved:
        warnings.append("Kontekstforhold kræver gennemgang: " + ", ".join(sorted({item.kind for item in unresolved})) + ".")
    if any(item.handling == "controlled" for item in dataset.annotations) and not dataset.controls:
        issues.append("Et kontekstforhold er mærket modelleret, men datasættet har ingen kontrolvariable.")
    if any(item.kind == "kpi_change" for item in dataset.annotations):
        issues.append("KPI-definitionen kan ikke skifte i et træningsdatasæt.")
    monetary_rate = [row.revenuePerKpi is not None for row in rows]
    if any(monetary_rate) and not all(monetary_rate):
        issues.append("Omregningsværdi pr. udfald skal være dækket i hele perioden.")
    if len(rows) > 1 and all(row.kpi is not None for row in rows) and len({row.kpi for row in rows}) == 1:
        issues.append("Forretnings-KPI varierer ikke.")
    if dates and len(dates) - specification.holdoutWeeks < max(specification.knots + 4, 8):
        warnings.append("Der er for få træningsuger til den valgte holdoutlængde og modelspecifikation.")

    variation = []
    correlations = []
    if len(complete_weeks) == len(dates) and len(dates) >= 3 and not missing_rows:
        spends = np.array([[sum(row.spend[channel] for row in by_week[when]) for channel in dataset.channels] for when in dates])
        media = np.array([[sum(row.media[channel] for row in by_week[when]) for channel in dataset.channels] for when in dates])
        for index, channel in enumerate(dataset.channels):
            spend_vector = spends[:, index]
            media_vector = media[:, index]
            media_mean = float(media_vector.mean())
            spend_mean = float(spend_vector.mean())
            media_cv = float(media_vector.std() / media_mean) if media_mean > 0 else None
            spend_cv = float(spend_vector.std() / spend_mean) if spend_mean > 0 else None
            variation.append({
                "id": channel, "spend": float(spend_vector.sum()), "media": float(media_vector.sum()),
                "spendVariation": spend_cv, "mediaVariation": media_cv,
                "minWeeklySpend": float(spend_vector.min()), "maxWeeklySpend": float(spend_vector.max()),
            })
            if not media_cv or spend_mean <= 0:
                issues.append(f"{channel} har ingen identificerbar variation i eksponering eller verificerbart spend.")
            elif media_cv < policy.minRelativeVariation or not spend_cv or spend_cv < policy.minRelativeVariation:
                warnings.append(f"{channel} har lav relativ variation i forbrug eller eksponering.")
        for key in dataset.controls:
            if len({row.controls[key] for row in rows}) == 1:
                target = issues if longest >= minimum else warnings
                target.append(f"Kontrolvariablen {key} varierer ikke og skal fjernes eller erstattes.")
        if len(dataset.channels) > 1:
            with np.errstate(invalid="ignore", divide="ignore"):
                matrix = np.corrcoef(media, rowvar=False)
            for a, channel in enumerate(dataset.channels):
                for b in range(a + 1, len(dataset.channels)):
                    corr = float(matrix[a, b])
                    if not np.isfinite(corr):
                        continue
                    correlations.append({"left": channel, "right": dataset.channels[b], "correlation": corr})
                    if abs(corr) >= 0.9999:
                        issues.append(f"{channel} og {dataset.channels[b]} varierer stort set identisk.")
                    elif abs(corr) >= policy.maxCorrelation:
                        warnings.append(f"{channel} og {dataset.channels[b]} varierer ofte samtidig.")
    parameters = specification.knots + len(dataset.controls) + 3 * len(dataset.channels) + 2
    if len(rows) and len(rows) < 5 * parameters:
        warnings.append("Antallet af observationer er lavt i forhold til modellens omtrentlige kompleksitet.")

    history_issue = f"{longest} sammenhængende uger. Politikken kræver mindst {minimum} uger for {'geo' if geo_level else 'national'}."
    if issues:
        status = "invalid_dataset"
        if longest < minimum:
            issues.append(history_issue)
    elif longest < minimum:
        status = "insufficient_history"
        issues.append(history_issue)
    else:
        status = "ready_to_fit"
    return {
        "status": status, "weeks": longest, "minimumWeeks": minimum,
        "scope": "geo" if geo_level else "national", "geos": geographies, "channels": dataset.channels,
        "issues": sorted(set(issues)), "warnings": sorted(set(warnings)), "channelResults": None,
        "missingFieldExamples": missing_rows[:10], "variation": variation, "correlations": correlations,
        "annotationCount": len(dataset.annotations), "approximateParameters": parameters,
        "inputChecksum": checksum(locked_data(dataset)), "snapshotId": dataset.snapshotId,
        "preparationChecksum": dataset.preparationChecksum, "controlAggregation": dataset.controlAggregation,
        "currency": dataset.currency, "kpi": dataset.kpi, "evidenceMode": dataset.evidenceMode,
        "from": dates[0].isoformat() if dates else None, "to": dates[-1].isoformat() if dates else None,
    }
