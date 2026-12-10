import { expect, test } from "@playwright/test";

const period = "from=2026-10-27&to=2026-11-23";

test("gemmer kolonnevalg og rækkefølge i Økonomi", async ({ page }) => {
  await page.goto(`/budget?${period}`);
  const table = page.getByRole("table", { name: "Annonceresultater pr. kanal og konto" });
  await expect(table.getByRole("columnheader", { name: "Tilskrevet ROAS" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Tilskrevne konverteringer" })).toBeVisible();
  await page.getByRole("link", { name: "Tilpas kolonner" }).click();
  await expect(page).toHaveURL(/\/settings.*#economy-view$/);
  const settings = page.locator("#economy-view");
  await settings.getByRole("button", { name: "Redigér kolonner" }).click();
  const editor = page.getByRole("dialog", { name: "Kolonner i Økonomi" });
  await editor.getByRole("checkbox", { name: "Tilskrevet værdi" }).uncheck();
  await editor.getByRole("checkbox", { name: "Klik", exact: true }).check();
  await editor.getByRole("button", { name: "Flyt Klik op", exact: true }).click();
  await editor.getByRole("button", { name: "Gem visning" }).click();
  await expect(settings.getByRole("status")).toHaveText("Visningen er gemt.");
  await page.goto(`/budget?${period}`);
  await expect(table.getByRole("columnheader")).toHaveText(["Kanal og konto", "Tilskrevet ROAS", "Tilskrevne konverteringer", "Klik", "Forbrug"]);
  await page.reload();
  await expect(table.getByRole("columnheader", { name: "Klik", exact: true })).toBeVisible();
  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(table).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
  await page.getByRole("link", { name: "Tilpas kolonner" }).click();
  await settings.getByRole("button", { name: "Redigér kolonner" }).click();
  await editor.getByRole("button", { name: "Gendan standard" }).click();
  await editor.getByRole("button", { name: "Gem visning" }).click();
  await expect(settings.getByRole("status")).toHaveText("Visningen er gemt.");
});
