"use client";

import { campaignColumns, campaignViewId, campaignViewKind, defaultCampaignColumns } from "./campaign-data";
import { ViewColumnSettings } from "./view-column-settings";

export function CampaignViewSettings() {
  return <ViewColumnSettings id={campaignViewId} settingKind={campaignViewKind} title="Kampagnevisning"
    description="Vælg kolonnerne i Kampagner, og flyt dem op eller ned for at ændre rækkefølgen. Kampagnenavnet vises altid først."
    options={campaignColumns} defaults={defaultCampaignColumns} />;
}
