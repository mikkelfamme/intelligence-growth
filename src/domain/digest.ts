// Dagsopsummering: én tekst, der kan læses i appen eller kopieres til en mail eller Teams-besked.
// Ren funktion. Appen sender intet selv.

import type { TriggeredAlert } from "./alerts";
import type { Signal } from "./today";

export type DigestInput = {
  headline: string;
  asOf: string;
  demo: boolean;
  alerts: TriggeredAlert[];
  signals: Signal[];
  todo: Array<{ text: string; detail?: string }>;
  trustSummary: string;
  live: { status: string; reason?: string };
};

export type DigestSection = { title: string; lines: string[] };

const time = (value: string) => new Intl.DateTimeFormat("da-DK", {
  weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Copenhagen",
}).format(new Date(value));

export function digestSections(input: DigestInput): DigestSection[] {
  const alertTexts = new Set(input.alerts.map((alert) => alert.metric));
  const sections: DigestSection[] = [{ title: "Kort fortalt", lines: [input.headline] }];
  if (input.alerts.length) sections.push({ title: "Alarmer", lines: input.alerts.map((alert) => `${alert.name}: ${alert.text}`) });
  const signals = input.signals.filter((signal) => !alertTexts.has(signal.metric)).slice(0, 5);
  if (signals.length) sections.push({ title: "Det har ændret sig", lines: signals.map((signal) => signal.text) });
  if (input.todo.length) sections.push({ title: "Det skal du gøre", lines: input.todo.map((item) => item.detail ? `${item.text}. ${item.detail}` : item.text) });
  const data = [input.trustSummary];
  if (input.live.status === "unavailable" && input.live.reason) data.push(input.live.reason);
  if (input.live.status === "partial") data.push("Nogle live-kilder svarede ikke. Dagens tal kan være for lave.");
  sections.push({ title: "Datagrundlag", lines: data });
  return sections;
}

export function digestText(input: DigestInput) {
  const head = `Dagsopsummering, ${time(input.asOf)}${input.demo ? " (DEMODATA, ikke rigtige tal)" : ""}`;
  return [head, ...digestSections(input).flatMap((section) => ["", section.title.toUpperCase(), ...section.lines.map((line) => `• ${line}`)])].join("\n");
}
