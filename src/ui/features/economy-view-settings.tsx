"use client";

import { ViewColumnSettings } from "./view-column-settings";

export const economyColumnSettings = {
  settingKind: "economy_view",
  id: "economy-view",
  options: [
    { id: "roas", label: "Tilskrevet ROAS", description: "Annonceplatformens tilskrevne værdi pr. krone brugt i samme opgørelse." },
    { id: "conversions", label: "Tilskrevne konverteringer", description: "Resultater som annonceplatformen tilskriver annoncerne, opdelt efter handling." },
    { id: "spend", label: "Forbrug", description: "Registreret annonceforbrug i kontoens valuta." },
    { id: "attribution", label: "Tilskrevet værdi", description: "Værdien som annonceplatformen tilskriver hver type konvertering." },
    { id: "clicks", label: "Klik" },
    { id: "impressions", label: "Visninger" },
    { id: "ctr", label: "Klikrate", description: "Klik divideret med visninger." },
    { id: "cpc", label: "Pris pr. klik", description: "Forbrug divideret med klik." },
  ],
  defaults: ["roas", "conversions", "spend", "attribution"],
} as const;

export function EconomyViewSettings() {
  return <ViewColumnSettings {...economyColumnSettings} title="Kolonner i Økonomi" description="Vælg de tal, du vil se under Digitale kanaler." />;
}
