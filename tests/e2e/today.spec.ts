import { expect, test } from "@playwright/test";

test("forsiden svarer på i dag, i går, ændringer og opgaver", async ({ page }) => {
  const reply = page.waitForResponse(response => response.url().includes("/api/v1/today"));
  await page.goto("/overview");
  const response = await reply;
  expect(response.ok()).toBe(true);
  expect(response.headers()["server-timing"]).toMatch(/history;dur=\d+.*app;dur=/);
  const brief = page.getByRole("region", { name: /^I går \(/ });
  await expect(brief).toBeVisible();
  await expect(brief.getByText("Demotal", { exact: true })).toBeVisible();
  const ledger = brief.getByRole("table", { name: "Nøgletal i dag og i går" });
  await expect(ledger.getByRole("columnheader", { name: /I dag/ })).toBeVisible();
  await expect(ledger.getByRole("rowheader", { name: "Ordrer" })).toBeVisible();
  await expect(brief.getByRole("heading", { name: "Det har ændret sig" })).toBeVisible();
  await expect(brief.getByRole("heading", { name: "Det skal du gøre" })).toBeVisible();
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(brief).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
});

test("datafriskhed kan altid åbnes og viser hver kilde", async ({ page }) => {
  await page.goto("/campaigns");
  await expect(page.getByTestId("demo-indicator")).toBeVisible();
  await page.getByRole("button", { name: /^Datafriskhed:/ }).click();
  const dialog = page.getByRole("dialog", { name: "Datafriskhed" });
  await expect(dialog.getByRole("link", { name: "Google Ads", exact: true })).toBeVisible();
  await expect(dialog.getByText("Testdata").first()).toBeVisible();
});

test("dagsopsummering og alarmer vises i appen uden at sende noget", async ({ page }) => {
  await page.goto("/overview");
  const brief = page.getByRole("region", { name: /^I går \(/ });
  await expect(brief.getByText(/^Standardalarmer: 3 kontrolleret/)).toBeVisible();
  await brief.getByRole("button", { name: "Dagsopsummering" }).click();
  const dialog = page.getByRole("dialog", { name: "Dagsopsummering" });
  await expect(dialog.getByRole("heading", { name: "Kort fortalt" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Datagrundlag" })).toBeVisible();
  await expect(dialog.getByText("Demotal", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Kopiér opsummering" })).toBeVisible();
  await page.keyboard.press("Escape");
  await brief.getByRole("link", { name: "Lav dine egne alarmer" }).click();
  await expect(page.getByRole("dialog", { name: "Alarmer" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Nøgletal" })).toBeVisible();
});
