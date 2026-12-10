import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const period = "from=2026-10-27&to=2026-11-23";

test("Kampagnekolonner gemmes i den valgte rækkefølge og vises på mobil", async ({ page }) => {
  await page.goto(`/campaigns?${period}`);
  const headers = page.getByRole("table", { name: "Kampagner" }).getByRole("columnheader");
  const defaults = ["Kampagne", "Måling i perioden", "Tilskrevet ROAS", "Status", "Formål", "Følg"];
  await expect(headers).toHaveText(defaults);
  await page.getByRole("link", { name: "Tilpas kolonner" }).click();
  const settings = page.locator("#kampagnevisning");
  await settings.getByRole("button", { name: "Redigér kolonner" }).click();
  const dialog = page.getByRole("dialog", { name: "Kampagnevisning" });
  await dialog.getByRole("checkbox", { name: "Forbrug", exact: true }).check();
  await dialog.getByRole("checkbox", { name: "Formål", exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Flyt Forbrug op", exact: true }).click();
  await dialog.getByRole("button", { name: "Gem visning", exact: true }).click();
  await expect(settings.getByRole("status")).toHaveText("Visningen er gemt.");

  await page.goto(`/campaigns?${period}`);
  const selected = ["Kampagne", "Måling i perioden", "Tilskrevet ROAS", "Status", "Forbrug", "Følg"];
  await expect(headers).toHaveText(selected);
  await page.reload();
  await expect(headers).toHaveText(selected);
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width > 767) await expect(headers).toHaveText(selected);
    else await expect(page.getByRole("list", { name: "Kampagner", exact: true }).getByRole("listitem").first().locator("dt")).toHaveText(selected.slice(1));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  }

  await page.getByRole("link", { name: "Tilpas kolonner" }).click();
  await settings.getByRole("button", { name: "Redigér kolonner" }).click();
  await dialog.getByRole("button", { name: "Gendan standard", exact: true }).click();
  await dialog.getByRole("button", { name: "Gem visning", exact: true }).click();
  await expect(settings.getByRole("status")).toHaveText("Visningen er gemt.");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/campaigns?${period}`);
  await expect(headers).toHaveText(defaults);
});

test("campaign template, percentage shares, saved following and account filtering on Funnel", async ({ page }, testInfo) => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const campaignName = `Kendskab på Sjælland · ${suffix}`;
  const templateName = `Sjælland · dagsbilletter · ${suffix}`;
  await page.goto(`/settings?${period}`);
  await page.getByRole("button", { name: "Ny skabelon", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Skabelonnavn", { exact: true }).fill(templateName);
  await dialog.getByLabel("Google Ads-konto", { exact: true }).selectOption({ label: "B2C" });
  await dialog.getByLabel("Marked (land)", { exact: true }).selectOption("DK");
  await dialog.getByLabel("Område", { exact: true }).fill("Sjælland");
  await dialog.getByLabel("Produkt", { exact: true }).selectOption("day_ticket");
  await dialog.getByLabel("Primært formål", { exact: true }).selectOption("awareness");
  await dialog.getByRole("button", { name: "Gem skabelon", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Skabelonen er gemt.");

  await page.goto(`/campaigns?${period}`);
  await page.getByRole("button", { name: "Opret kampagne", exact: true }).first().click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Start fra en skabelon", { exact: true }).selectOption({ label: templateName });
  await expect(dialog.getByLabel("Område", { exact: true })).toHaveValue("Sjælland");
  await expect(dialog.getByLabel("Kilde", { exact: true })).toHaveValue("google_ads");
  await expect(dialog.getByLabel("Primært formål", { exact: true })).toHaveValue("awareness");
  await dialog.getByLabel("Kampagnenavn", { exact: true }).fill(campaignName);
  await dialog.getByLabel("Status", { exact: true }).selectOption("active");
  await dialog.getByLabel("Følg på Mit overblik", { exact: true }).check();
  await dialog.getByText("Flere formål", { exact: true }).click();
  await dialog.getByLabel("Overvejelse", { exact: true }).check();
  await dialog.getByLabel("Fordel forbrug mellem de valgte trin", { exact: true }).check();
  await dialog.getByLabel("Kendskab (%)", { exact: true }).fill("60");
  await dialog.getByLabel("Overvejelse (%)", { exact: true }).fill("20");
  await dialog.getByRole("button", { name: "Gem kampagne", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Fordel forbruget på i alt 100 %.");
  await dialog.getByLabel("Overvejelse (%)", { exact: true }).fill("40");
  await dialog.getByRole("button", { name: "Gem kampagne", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Kampagnen er gemt.");
  await dialog.getByRole("button", { name: "Luk", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByLabel("Kun kampagner jeg følger", { exact: true }).check();
  await expect(page).toHaveURL(/following=true/);
  await expect(page.getByRole("link", { name: campaignName, exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: `Stop med at følge ${campaignName}`, exact: true })).toHaveAttribute("aria-pressed", "true");

  await page.goto(`/funnel?${period}`);
  await page.getByRole("button", { name: "Google B2C", exact: true }).click();
  const awareness = page.getByRole("region", { name: "Kendskab", exact: true });
  const campaignLink = awareness.getByRole("list", { name: "Kendskab · kampagner" }).getByRole("link", { name: new RegExp(campaignName) });
  await expect(campaignLink).toBeVisible();
  await expect(page.getByRole("link", { name: /Sæsonbesøg · Meta/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Se Købsrejser", exact: true })).toBeVisible();

  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(campaignLink).toBeVisible();
    const phase = (await awareness.locator(".campaign-funnel-phase").boundingBox())!;
    const campaign = (await campaignLink.boundingBox())!;
    if (width > 767) {
      expect(campaign.x).toBeGreaterThan(phase.x + phase.width);
      expect(campaign.y).toBeLessThan(phase.y + phase.height);
    } else {
      expect(campaign.y).toBeGreaterThan(phase.y + phase.height);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath(`funnel-${width}.png`), fullPage: true });
  }
  const accessibility = await new AxeBuilder({ page }).include(".campaign-funnel-card").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(accessibility.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))).toEqual([]);
});

test("UTM campaign captures the exact QR link dimensions and can be edited", async ({ page }) => {
  await page.goto(`/campaigns?${period}&new=1`);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Kampagnenavn", { exact: true }).fill("TV2 Play · QR-test");
  await dialog.getByLabel("Kanal", { exact: true }).selectOption("other");
  await dialog.getByLabel("Kanalnavn", { exact: true }).fill("TV2 Play");
  await dialog.getByLabel("Hvad vil du følge?", { exact: true }).selectOption("utm");
  await expect(dialog.getByLabel("Kilde", { exact: true })).toHaveValue("ga4");
  await expect(dialog.getByLabel("Google Ads-konto", { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("Eksternt kampagne-id", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("Indsæt UTM-link", { exact: true }).fill("https://www.akvarium.example/billetter?utm_source=TV2_Play&utm_medium=qr&utm_campaign=Vinter_Pilot");
  await dialog.getByRole("button", { name: "Brug værdier fra link", exact: true }).click();
  await expect(dialog.getByLabel("utm_source", { exact: true })).toHaveValue("TV2_Play");
  await expect(dialog.getByLabel("utm_campaign", { exact: true })).toHaveValue("Vinter_Pilot");
  await dialog.getByLabel("Primært formål", { exact: true }).selectOption("consideration");
  await dialog.getByRole("button", { name: "Gem kampagne", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Kampagnen er gemt.");
  await expect(dialog.getByRole("link", { name: "Opsæt eller importér GA4 UTM-data", exact: true })).toHaveAttribute("href", /import=ga4_utm/);
  await page.reload();
  await expect(dialog.getByText("Vinter_Pilot", { exact: true })).toBeVisible();
  await dialog.getByText("Redigér kampagne", { exact: true }).click();
  await expect(dialog.getByLabel("utm_medium", { exact: true })).toHaveValue("qr");
});

test("gemt kampagneidé bliver til en planlagt kampagne med et redigerbart oplæg", async ({ page }) => {
  await page.goto(`/campaigns?${period}`);
  const heading = "Vurdér om siden kan bruges i en kampagne";
  const idea = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: heading }), hasText: "SEO-kalender" });
  await expect(idea).toContainText("Tjek billetsiden");
  await expect(idea).toContainText("Demodata");
  await expect(idea.getByRole("link", { name: "Se landingssiden" })).toHaveAttribute("href", "https://www.akvarium.example/billetter");
  await expect(idea.getByRole("link", { name: "Åbn sidetjekket" })).toHaveAttribute("href", /\/seo\?.*kind=check/);
  await idea.getByRole("link", { name: "Undersøg søgeord" }).click();
  await expect(page.getByLabel("Søgeord eller emne", { exact: true })).toHaveValue("akvarium billetter");
  await page.goBack();
  await expect(idea).toBeVisible();
  if (await idea.getByRole("button", { name: "Fjern fra gemte" }).isVisible()) {
    await idea.getByRole("button", { name: "Fjern fra gemte" }).click();
  }
  await idea.getByRole("button", { name: "Gem idé", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Mine gemte idéer" })).toBeVisible();
  await page.reload();
  await expect(idea.getByRole("button", { name: "Fjern fra gemte" })).toBeVisible();

  await idea.getByRole("button", { name: "Opret kladde" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Status", { exact: true })).toHaveValue("planned");
  await expect(dialog.getByLabel("Idé til kampagnen", { exact: true })).toHaveValue(/Tjek at siden har opdaterede datoer/);
  await dialog.getByLabel("Idé til kampagnen", { exact: true }).fill("Tjek billetprisen og datoerne på landingssiden før lancering.");
  await dialog.getByRole("button", { name: "Gem kampagne", exact: true }).click();
  await expect(dialog.getByText("Kampagnen er gemt.")).toBeVisible();
  await page.reload();
  await expect(dialog.getByRole("paragraph").filter({ hasText: "Tjek billetprisen og datoerne på landingssiden før lancering." })).toBeVisible();
});

test("Måling UTM / QR begrænser kampagneidéerne til GA4 og gendanner SEO-forslag ved nulstilling", async ({ page }) => {
  await page.goto(`/campaigns?${period}`);
  const ideas = page.locator("section.card").filter({ has: page.getByRole("heading", { name: "Kampagneidéer", exact: true }) });
  await page.getByText("Flere filtre", { exact: true }).click();
  await page.getByLabel("Måling", { exact: true }).selectOption("utm");
  await expect(page).toHaveURL(/tracking=utm/);
  await expect(ideas.getByText(/^GA4 ·/).first()).toBeVisible();
  await expect(ideas.getByText(/^Search Console ·|^SEO-kalender ·/)).toHaveCount(0);
  await page.getByRole("button", { name: "Nulstil kampagnefiltre" }).click();
  await expect(ideas.getByText(/^Search Console ·/)).toBeVisible();
  await expect(ideas.getByText(/^SEO-kalender ·/)).toBeVisible();
});
