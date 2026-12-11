import { expect, test } from "@playwright/test";

test("søger efter en målt forespørgsel, gemmer den med sit grundlag og redigerer efter genindlæsning", async ({ page }) => {
  const period = "from=2026-10-27&to=2026-11-23";
  await page.goto(`/keywords?${period}&q=akvarium+billet&page=${encodeURIComponent("https://www.akvarium.example/billetter")}`);
  await expect(page.getByRole("heading", { name: "Søgeord", exact: true })).toBeVisible();
  await expect(page.getByLabel("Søgeord eller emne")).toHaveValue("akvarium billet");
  await expect(page.getByLabel("Side på akvarium.example (valgfri)", { exact: true })).toHaveValue("https://www.akvarium.example/billetter");
  const region = page.getByRole("region", { name: "Søgeord med data fra Search Console" });
  const observed = region.getByRole("row").filter({ has: page.getByRole("button", { name: "Gem akvarium billetter", exact: true }) });
  await expect(observed).toContainText("6.482");
  await expect(page.getByText("Søgevolumen ukendt").first()).toBeVisible();

  await region.getByRole("button", { name: "Gem akvarium billetter", exact: true }).click();
  let drawer = page.getByRole("dialog");
  await expect(drawer.getByLabel("Søgeord", { exact: true })).toHaveValue("akvarium billetter");
  const note = `Kontrollér billetguiden. ${crypto.randomUUID()}`;
  await drawer.getByLabel("Bruges til").selectOption("website");
  await drawer.getByLabel("Notat").fill(note);
  await drawer.getByRole("button", { name: "Gem søgeord", exact: true }).click();
  await expect(page).toHaveURL(/id=[0-9a-f-]{36}/);
  await page.reload();
  drawer = page.getByRole("dialog");
  await expect(drawer.getByText(note, { exact: true }).first()).toBeVisible();
  await expect(drawer.getByText("6.482", { exact: true })).toBeVisible();
  await drawer.getByText("Redigér søgeord", { exact: true }).click();
  await drawer.getByLabel("Søgeord", { exact: true }).fill("billetter til akvarium");
  await drawer.getByLabel("Status").selectOption("ready");
  await drawer.getByRole("button", { name: "Gem", exact: true }).click();
  await expect(drawer.getByRole("status")).toHaveText("Ændringer er gemt.");
  await expect(drawer.getByText("akvarium billetter", { exact: true })).toBeVisible();
});

test("viser Google-estimater som tydelige eksempeltal i demo", async ({ page }) => {
  await page.goto("/keywords?q=akvarium+billetter&from=2026-10-27&to=2026-11-23");
  await page.getByRole("button", { name: "Se eksempeltal fra Keyword Planner", exact: true }).click();
  await expect(page.getByText("Eksempeltal", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Forslag fra Keyword Planner" })).toContainText("Estimat pr. måned");
  await expect(page.getByText("Danmark · Dansk · Udgangspunkt: akvarium billetter", { exact: true })).toBeVisible();
  for (const width of [820, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

test("sorterer de fire målinger med pile og husker filter, retning og tastaturfokus", async ({ page }) => {
  await page.goto(`/keywords?from=2026-10-27&to=2026-11-23&q=akvarium&exclude=${encodeURIComponent("børn")}`);
  const measured = page.getByRole("region", { name: "Søgeord med data fra Search Console" });
  const rows = measured.getByRole("rowheader");
  const metrics = [
    { label: "Visninger", descending: "akvarium billetter", ascending: "akvarium i vinterferien" },
    { label: "Klik", descending: "akvarium billetter", ascending: "akvarium parkering med barnevogn" },
    { label: "Klikrate", descending: "akvarium parkering", ascending: "akvarium parkering med barnevogn" },
    { label: "Placering", descending: "akvarium i vinterferien", ascending: "akvarium parkering" },
  ];
  for (const { label, descending, ascending } of metrics) {
    for (const direction of label === "Placering" ? ["ascending", "descending"] : ["descending", "ascending"]) {
      const current = direction === "ascending" ? "stigende" : "faldende";
      const opposite = direction === "ascending" ? "faldende" : "stigende";
      const button = measured.getByRole("button", { name: `Sortér ${label} ${current}`, exact: true });
      await button.focus();
      await button.press("Enter");
      const activeHeader = measured.locator(`th[aria-sort="${direction}"]`);
      const toggle = activeHeader.getByRole("button", { name: `Sortér ${label} ${opposite}`, exact: true });
      await expect(toggle).toBeFocused();
      await expect(rows.first().getByText(direction === "ascending" ? ascending : descending, { exact: true })).toBeVisible();
    }
  }

  await page.reload();
  await expect(measured.locator('th[aria-sort="descending"]')).toHaveText("Placering");
  await expect(rows.first().getByText("akvarium i vinterferien", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Søgeord eller emne")).toHaveValue("akvarium");
  await expect(page.getByRole("button", { name: "Fjern børn fra filteret" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("from")).toBe("2026-10-27");
  expect(new URL(page.url()).searchParams.get("to")).toBe("2026-11-23");

  await page.setViewportSize({ width: 390, height: 844 });
  await measured.getByRole("button", { name: "Sortér Placering stigende", exact: true }).click();
  await expect(measured.getByRole("button", { name: "Sortér Placering faldende", exact: true })).toBeInViewport();
  await expect(rows.first().getByText("akvarium parkering", { exact: true })).toBeAttached();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("skjuler akvarium og dyr i søgning og forslag, bevarer gemte søgeord og husker filteret i adressen", async ({ page }) => {
  await page.goto("/keywords?from=2026-10-27&to=2026-11-23");
  const measured = page.getByRole("region", { name: "Søgeord med data fra Search Console" });
  await expect(measured.getByText("akvarium billetter", { exact: true })).toBeVisible();
  await expect(measured.getByText("aarskort familie dyreliv", { exact: true })).toBeVisible();

  const saved = `akvarium og dyr ${crypto.randomUUID()}`;
  await page.getByRole("button", { name: "Gem eget søgeord", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByLabel("Søgeord", { exact: true }).fill(saved);
  await drawer.getByRole("button", { name: "Gem søgeord", exact: true }).click();
  await expect(page).toHaveURL(/id=[0-9a-f-]{36}/);
  await drawer.getByRole("button", { name: "Luk", exact: true }).click();
  const savedTable = page.getByRole("table", { name: "Gemte søgeord" });
  await expect(savedTable.getByText(saved, { exact: true })).toBeVisible();

  const planner = page.getByRole("region", { name: "Forslag fra Keyword Planner" });
  await page.getByLabel("Udgangspunkt i Keyword Planner").fill("dyr");
  await page.getByRole("button", { name: "Se eksempeltal fra Keyword Planner", exact: true }).click();
  await expect(planner.getByText("dyr", { exact: true })).toBeVisible();

  const filter = page.getByRole("region", { name: "Skjul ord", exact: true });
  const input = filter.getByLabel("Ord eller udtryk, du vil skjule");
  await input.fill("akvarium");
  await input.press("Enter");
  await expect(filter.getByRole("button", { name: "Fjern akvarium fra filteret" })).toBeVisible();
  await expect(measured.getByText("aarskort familie dyreliv", { exact: true })).toBeVisible();
  await expect(measured.getByText("akvarium billetter", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Filteret skjuler alle idéer", { exact: true })).toBeVisible();

  await input.fill("dyr");
  await filter.getByRole("button", { name: "Tilføj", exact: true }).click();
  await expect(page.getByText("Filteret skjuler alle forslag fra Keyword Planner", { exact: true })).toBeVisible();
  await expect(savedTable.getByText(saved, { exact: true })).toBeVisible();
  await page.reload();
  await expect(filter.getByRole("button", { name: "Fjern akvarium fra filteret" })).toBeVisible();
  await expect(filter.getByRole("button", { name: "Fjern dyr fra filteret" })).toBeVisible();
  await expect(measured.getByText("aarskort familie dyreliv", { exact: true })).toBeVisible();
  await expect(measured.getByText("akvarium billetter", { exact: true })).toHaveCount(0);

  await page.getByLabel("Søgeord eller emne").fill("akvarium billet");
  await page.getByRole("button", { name: "Find søgeord", exact: true }).click();
  await expect(page.getByText("Filteret skjuler alle søgeord med målinger", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Ryd søgning", exact: true }).click();
  await expect(page.getByLabel("Søgeord eller emne")).toHaveValue("");
  await expect(measured.getByText("aarskort familie dyreliv", { exact: true })).toBeVisible();
  await expect(filter.getByRole("button", { name: "Fjern dyr fra filteret" })).toBeVisible();

  await filter.getByLabel("Ord skal findes som").selectOption("contains");
  await expect(page.getByText("Filteret skjuler alle søgeord med målinger", { exact: true })).toBeVisible();
  await filter.getByRole("button", { name: "Fjern akvarium fra filteret" }).click();
  await expect(measured.getByText("akvarium billetter", { exact: true })).toBeVisible();
  await expect(filter.getByRole("button", { name: "Fjern dyr fra filteret" })).toBeVisible();
  await page.goBack();
  await expect(filter.getByRole("button", { name: "Fjern akvarium fra filteret" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(filter.getByRole("button", { name: "Ryd filter", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await filter.getByRole("button", { name: "Ryd filter", exact: true }).click();
  await expect(measured.getByText("akvarium billetter", { exact: true })).toBeVisible();
  await expect(filter.getByRole("list", { name: "Ord i filteret" })).toHaveCount(0);
  await expect(savedTable.getByText(saved, { exact: true })).toBeVisible();
});
