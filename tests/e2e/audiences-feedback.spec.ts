import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("gemt Klaviyo-målgruppe kan evalueres og knyttes til en lokal handling", async ({ page }) => {
  await page.goto("/audiences");
  await expect(page.getByTestId("demo-indicator")).toBeVisible();
  await page.getByRole("link", { name: "Opret Årskort-målgruppe" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Klaviyo-segment-id")).toHaveValue("fixture-aarskort-300");
  await dialog.getByLabel("Navn", { exact: false }).first().fill("Årskort · Browserprøve");
  const create = page.waitForResponse((reply) => reply.request().method() === "POST" && new URL(reply.url()).pathname === "/api/v1/audiences");
  await dialog.getByRole("button", { name: "Gem målgruppe" }).click();
  const saved = await create;
  expect(saved.ok(), await saved.text()).toBe(true);
  const audience = (await saved.json()).data;
  expect(audience.data).toMatchObject({ audienceSource: "klaviyo", rule: { field: "segment", value: "fixture-aarskort-300" } });

  const evaluate = page.waitForResponse((reply) => reply.request().method() === "POST" && reply.url().endsWith("/evaluate"));
  await dialog.getByRole("button", { name: "Evaluér målgruppe" }).click();
  const evaluation = await evaluate;
  expect(evaluation.ok()).toBe(true);
  const data = (await evaluation.json()).data;
  expect(data).toMatchObject({ count: 6, source: "klaviyo", sourceStatus: "demo", evidenceMode: "demo" });
  expect(data).not.toHaveProperty("memberKeys");
  await expect(dialog.getByRole("heading", { name: "Seneste opgørelse" })).toBeVisible();
  await page.reload();
  await expect(dialog.getByRole("heading", { name: "Seneste opgørelse" })).toBeVisible();

  const preview = page.waitForResponse((reply) => reply.request().method() === "POST" && reply.url().endsWith("/export-preview"));
  await dialog.getByRole("button", { name: "Forhåndsvis eksport" }).click();
  expect((await (await preview).json()).data).toMatchObject({ platformStatus: "not_submitted", verifiedApplied: false, matchCount: null });

  await dialog.getByRole("link", { name: "Opret opfølgning" }).click();
  await expect(dialog.getByLabel("Titel", { exact: true })).toHaveValue(/Gennemgå målgruppe/);
  const action = page.waitForResponse((reply) => reply.request().method() === "POST" && new URL(reply.url()).pathname === "/api/v1/actions");
  await dialog.getByRole("button", { name: "Gem", exact: true }).click();
  const savedAction = await action;
  expect(savedAction.ok(), await savedAction.text()).toBe(true);
  expect((await savedAction.json()).data.data).toMatchObject({ objectId: audience.id, objectRoute: "/audiences" });
});
