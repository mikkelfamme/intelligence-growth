import { expect, test } from "@playwright/test";
import type { APIResponse, Page, Response } from "@playwright/test";

async function payload(reply: APIResponse | Response) {
  expect(reply.ok(), JSON.stringify(await reply.json().catch(() => ({})))).toBeTruthy();
  return (await reply.json()).data;
}

async function save(page: Page) {
  const reply = page.waitForResponse((response) => response.url().endsWith("/api/v1/seo/checks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Gem påmindelse", exact: true }).click();
  return payload(await reply);
}

test("SEO-kalender gemmer fra en klikbar dato, viser resultat og planlægger opfølgning", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto("/seo?month=2026-11-24");
  await expect(page.getByRole("heading", { name: "SEO-kalender", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Opret påmindelse den 23\. nov\./ }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByLabel("Dato for tjek")).toHaveValue("2026-11-23");
  const url = "https://www.akvarium.example/seo-browserproeve";
  await drawer.getByLabel("Side på akvarium.example").fill(url);
  await drawer.getByRole("radio", { name: /Kort SEO-analyse/ }).check();
  await drawer.getByLabel("Det vil jeg huske").fill("Kontrollér den nye titel til billetsiden.");
  const record = await save(page);
  expect(record.data).toMatchObject({ url, scheduledDate: "2026-11-23", taskType: "short_audit", status: "planned" });
  await expect(page).toHaveURL(/kind=check/);
  await expect(drawer.getByText("Kontrollér den nye titel til billetsiden.", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "Kør kort analyse", exact: true }).click();
  await expect(drawer.getByText("Demoresultat med eksempeldata.", { exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(drawer.getByText("Eksempel på sæsonside", { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(drawer.getByText("Demoresultat med eksempeldata.", { exact: true })).toBeVisible();
  const reminder = await payload(await page.request.get("/api/v1/actions"));
  expect(reminder.items.some((item: { data: Record<string, unknown> }) => item.data.objectId === record.id &&
    item.data.objectKind === "seo_check" && item.data.dueDate === "2026-11-23")).toBe(true);
  await drawer.getByRole("button", { name: "Markér som udført", exact: true }).click();
  await expect(drawer.getByText("Udført", { exact: true })).toBeVisible();
  const remaining = await payload(await page.request.get("/api/v1/actions"));
  expect(remaining.items.some((item: { data: Record<string, unknown> }) => item.data.objectId === record.id)).toBe(false);
  await drawer.getByRole("button", { name: "Planlæg næste tjek", exact: true }).click();
  await expect(drawer.getByLabel("Side på akvarium.example")).toHaveValue(url);
  await expect(drawer.getByRole("radio", { name: /Kort SEO-analyse/ })).toBeChecked();
  const next = await save(page);
  expect(next.id).not.toBe(record.id);
  expect(next.data.scheduledDate > record.data.scheduledDate).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("grundig SEO-analyse viser indeksering og tilgængeligheden af Search Console-tal", async ({ page }) => {
  await page.goto("/seo");
  await page.getByRole("button", { name: "Opret påmindelse", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByLabel("Side på akvarium.example").fill("https://www.akvarium.example/vintertest-browserproeve");
  await drawer.getByRole("radio", { name: /Grundig SEO-analyse/ }).check();
  await save(page);
  await drawer.getByRole("button", { name: "Kør grundig analyse", exact: true }).click();
  await expect(drawer.getByRole("heading", { name: "Vises siden i Google?" })).toBeVisible({ timeout: 25_000 });
  await expect(drawer.getByRole("heading", { name: "Synlighed i Google", exact: true })).toBeVisible();
  await expect(drawer.getByText("Siden beder søgemaskiner om at udelade den", { exact: true })).toBeVisible();
  await expect(drawer.getByText("Der mangler hentede Search Console-tal for denne side i perioden.", { exact: true })).toBeVisible();
});

test("SEO-forslag viser grundlag og kan skjules, gendannes og planlægges", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/seo");
  const panel = page.locator("section.card").filter({ has: page.getByRole("heading", { name: "Forslag til næste tjek", exact: true }) });
  await expect(panel.getByText("Forslag baseret på demonstrationsdata", { exact: true })).toBeVisible();
  const winter = panel.getByRole("listitem").filter({ has: page.getByRole("link", { name: "/vinteroplevelser", exact: true }) });
  await expect(winter.getByText("Tjek først", { exact: true })).toBeVisible();
  await expect(winter.getByText("Sidetjekket fandt en noindex-instruktion.", { exact: true })).toBeVisible();
  const initial = await payload(await page.request.get("/api/v1/seo/suggestions"));
  expect(initial.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "click_drop", detail: expect.stringContaining("112 klik mod 224") }),
    expect.objectContaining({ rule: "content" }), expect.objectContaining({ rule: "repeat" }),
  ]));
  await winter.getByRole("button", { name: /^Se grundlag:/ }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Resultat", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await winter.getByRole("button", { name: /^Skjul forslag:/ }).click();
  await expect(panel.getByText("Skjulte forslag (1)", { exact: true })).toBeVisible();
  await page.reload();
  await panel.getByText("Skjulte forslag (1)", { exact: true }).click();
  await winter.getByRole("button", { name: /^Vis forslag igen:/ }).click();
  await expect(winter.getByRole("button", { name: "Planlæg tjek", exact: true })).toBeVisible();
  await winter.getByRole("button", { name: "Planlæg tjek", exact: true }).click();
  await expect(page).toHaveURL(/suggestion=[a-f0-9]{64}/);
  await page.reload();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByLabel("Side på akvarium.example")).toHaveValue("https://www.akvarium.example/vinteroplevelser");
  await expect(drawer.getByLabel("Dato for tjek")).toHaveValue("2026-11-24");
  await expect(drawer.getByRole("radio", { name: /^Sidetjek/ })).toBeChecked();
  await expect(drawer.getByLabel("Det vil jeg huske")).toHaveValue(/noindex-instruktion/);
  const reminder = await save(page);
  await expect(page).toHaveURL(new RegExp("id=" + reminder.id));
  const revised = await payload(await page.request.get("/api/v1/seo/suggestions"));
  expect(revised.items.find((item: { url: string }) => item.url.endsWith("/vinteroplevelser")).planned.id).toBe(reminder.id);
  await page.keyboard.press("Escape");
  await winter.getByRole("button", { name: /^Åbn planen/ }).click();
  await expect(page).toHaveURL(new RegExp("id=" + reminder.id));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
