import type { budgetForecast } from "./budget";
import { Amount } from "./metrics";

type Forecast = ReturnType<typeof budgetForecast>;
type Dates = { from: string; to: string; completeThrough: string; requestedThrough: string; currency: string };

function danishDate(value: string) {
  return new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "long", timeZone: "Europe/Copenhagen" })
    .format(new Date(value + "T12:00:00Z"));
}

export function describeBudgetPosition(forecast: Forecast, dates: Dates) {
  const amount = (value: string) => new Intl.NumberFormat("da-DK", {
    style: "currency", currency: dates.currency, maximumFractionDigits: 0,
  }).format(Number(value));
  const delta = forecast.spend !== null && forecast.plannedToDate !== null
    ? new Amount(forecast.spend).minus(forecast.plannedToDate) : null;
  const difference = delta?.isZero() ? "På planen"
    : delta ? `${amount(delta.abs().toString())} ${delta.gt(0) ? "over" : "under"} planen` : null;
  const covered = dates.completeThrough >= dates.from;
  const gap = dates.completeThrough < dates.requestedThrough;
  const coveredPeriod = covered ? dates.from === dates.completeThrough ? danishDate(dates.from)
    : `${danishDate(dates.from)} til og med ${danishDate(dates.completeThrough)}` : null;
  const when = dates.from === dates.completeThrough ? `Den ${coveredPeriod}` : `Fra ${coveredPeriod}`;
  const base = delta !== null && forecast.spend !== null && forecast.plannedToDate !== null
    ? `${when} er der brugt ${amount(forecast.spend)} i denne budgetplan. Der var afsat ${amount(forecast.plannedToDate)} til de samme dage. ${difference === "På planen" ? "Forbruget svarer til planen." : `Det er ${difference}.`}`
    : forecast.reason === "unsupported_dimension" ? "Datakilden kan ikke vise forbrug for det valgte produkt, land eller den valgte kanal."
      : dates.requestedThrough < dates.from ? "Budgetperioden er endnu ikke startet." : "Der mangler sammenhængende forbrugstal fra starten af budgetperioden.";
  const projection = forecast.projectedTotal !== null && !forecast.horizonComplete
    ? `Hvis du fortsætter med at bruge penge som hidtil, er skønnet ${amount(forecast.projectedTotal)} ved udgangen af perioden den ${danishDate(dates.to)}. Skønnet bygger på ${forecast.elapsedActiveDays} afsluttede dage med planlagt forbrug.`
    : null;
  const openDays = forecast.days.filter(day => !day.elapsed && new Amount(day.weight).gt(0));
  const uniform = openDays.every(day => day.weight === "1") && openDays.length === forecast.days.filter(day => !day.elapsed).length;
  const daily = !gap && uniform && forecast.remainingDailyAllowance !== null
    ? new Amount(forecast.remainingDailyAllowance).floor().toString() : null;
  const canSpend = forecast.disposableRemaining !== null && new Amount(forecast.disposableRemaining).gt(0);
  const committed = new Amount(forecast.outstandingCommitments).gt(0) && forecast.disposableRemaining !== null;
  let recommendation = "Åbn budgetplanen og tjek, hvilke annonceudgifter den dækker.";
  if (dates.requestedThrough < dates.from) {
    recommendation = "Brug budgetplanen til at sætte rammen, inden perioden starter.";
  } else if (gap || forecast.spend === null) {
    recommendation = "Tjek de manglende dage i datakilden, før du justerer budgettet.";
  } else if (forecast.horizonComplete) {
    recommendation = "Tjek, om slutbeløbet stemmer med det registrerede forbrug i annoncekontoen.";
  } else if (!canSpend) {
    recommendation = "Rammen er brugt, eller resten er allerede aftalt. Tjek, om det nuværende dagsbudget skal sættes ned, eller om du vil justere den planlagte ramme.";
  } else if (daily !== null && delta?.gt(0)) {
    recommendation = `Tjek dagsbudgettet i annoncekontoen. Hvis du vil holde rammen, kan du i gennemsnit bruge højst ${amount(daily)} om dagen de næste ${openDays.length} dage${committed ? ", efter at aftalte udgifter er trukket fra" : ""}.`;
  } else if (delta?.gt(0)) {
    recommendation = "Tjek dagsbudgettet i annoncekontoen. Brug de beløb, der er afsat til de enkelte dage, når du planlægger en justering.";
  }
  return {
    description: base,
    recommendation,
    difference,
    differenceToPlan: delta?.toString() ?? null,
    projection,
    coveredPeriod,
    gap,
    dailyAmount: daily,
    remainingDays: openDays.length,
    hasUnevenDays: openDays.length > 0 && !uniform,
  };
}
