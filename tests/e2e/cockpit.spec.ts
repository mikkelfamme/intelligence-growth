import { expect, test, type APIResponse, type Page } from "@playwright/test";

const period = "from=2026-10-27&to=2026-11-23";

test("periodevælger viser det navn og interval som overblikket bruger", async ({ page }) => {
  await page.goto("/overview?" + period);
  const date = page.getByRole("button", { name: "Ændr periode og filtre" });
  await expect(date).toContainText("Seneste 28 dage");
  await date.click();
  await page.getByRole("button", { name: "Seneste 3 måneder" }).click();
  const updated = page.waitForResponse(reply => reply.url().includes("/api/v1/overview?") && reply.url().includes("from=2026-08-24"));
  await page.getByRole("button", { name: "Anvend filtre" }).click();
  expect((await updated).ok()).toBe(true);
  await expect(date).toContainText("Seneste 3 måneder");
  await expect(page).toHaveURL(/from=2026-08-24.*to=2026-11-23/);
});

test("overblik viser nøgletal og ROAS på tre skærmbredder", async ({ page }) => {
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/overview?" + period);
    const roas = page.getByRole("button", { name: /ROAS – vis datagrundlag/ });
    await expect(roas).toContainText(/\d×/);
    await expect(roas).toContainText("Google Ads B2C");
    await expect(page.getByRole("img", { name: /Graf over .*ROAS/ })).toBeVisible();
    await expect(page.locator(".kpi-grid .metric-card")).toHaveCount(8);
    await expect(page.getByRole("button", { name: /Gns. købsværdi i GA4/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
  await page.goto("/settings?" + period);
  await page.getByRole("link", { name: "Tilpas Mit overblik" }).click();
  const editor = page.getByRole("dialog", { name: "Tilpas overblik" });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("checkbox", { name: "ROAS", exact: true })).toBeChecked();
  await expect(editor.getByRole("checkbox", { name: "Salg fra webshop", exact: true })).toBeChecked();
});

async function responseData<T>(response: APIResponse): Promise<T> {
  const body = await response.json();
  expect(response.ok(), JSON.stringify(body.error)).toBe(true);
  return body.data as T;
}

function mutationHeaders(baseURL: string) {
  return { Origin: new URL(baseURL).origin, "Idempotency-Key": crypto.randomUUID() };
}

async function readStatus(page: Page, actionId: string) {
  const action = await responseData<{ data: { status: string } }>(await page.request.get("/api/v1/actions/" + actionId));
  return action.data.status;
}

test("kampagnehandlinger kan prioriteres og afsluttes fra begge visninger", async ({ page, baseURL }) => {
  const campaigns = await responseData<{ items: { id: string }[] }>(await page.request.get("/api/v1/campaigns?" + period));
  expect(campaigns.items.length).toBeGreaterThan(0);
  const campaignId = campaigns.items[0].id;
  const actionTitle = "Kontrollér opfølgning på kampagne " + crypto.randomUUID().slice(0, 8);
  const action = await responseData<{ id: string }>(await page.request.post("/api/v1/actions", {
    headers: mutationHeaders(baseURL!), data: {
      title: actionTitle, objectRoute: "/campaigns", objectId: campaignId, dueDate: "2026-11-24", status: "new", score: 100,
    },
  }));

  await page.goto("/overview?" + period);
  const item = page.getByRole("listitem").filter({ hasText: actionTitle });
  await expect(item.getByText("Haster", { exact: true })).toBeVisible();
  await expect(item.getByRole("link", { name: "Åbn kampagnen" })).toHaveAttribute("href", new RegExp("/campaigns.*id=" + campaignId));
  await item.getByRole("combobox", { name: "Status for " + actionTitle }).selectOption("investigating");
  await expect.poll(() => readStatus(page, action.id)).toBe("investigating");
  const attempts: string[] = [];
  await page.route("**/api/v1/actions/" + action.id, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    attempts.push(route.request().headers()["idempotency-key"]);
    return attempts.length === 1 ? route.abort("failed") : route.continue();
  });
  await item.getByRole("button", { name: "Markér " + actionTitle + " som færdig" }).click();
  await expect(item.getByRole("alert")).toContainText("Forbindelsen blev afbrudt");
  await item.getByRole("button", { name: "Prøv igen" }).click();
  await expect(item).toHaveCount(0);
  expect(await readStatus(page, action.id)).toBe("closed");
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBeTruthy();
  expect(attempts[1]).toBe(attempts[0]);
  await page.unroute("**/api/v1/actions/" + action.id);

  await page.goto("/actions?" + period);
  const row = page.getByRole("row").filter({ hasText: actionTitle });
  const status = row.getByRole("combobox", { name: "Status for " + actionTitle });
  await expect(status).toHaveValue("closed");
  await status.selectOption("planned");
  await expect.poll(() => readStatus(page, action.id)).toBe("planned");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await expect(status).toHaveValue("planned");
});

test("Overblik viser kun fulgte aktive kampagner i den valgte periode", async ({ page, baseURL }) => {
  const portfolio = await responseData<{ items: {
    id: string; version: number; status: string; tracking: string; funding?: string; data: { name: string };
    metrics: { sessions?: number | string | null; attributedRoas?: string | null };
  }[] }>(await page.request.get("/api/v1/campaigns/portfolio?" + period));
  const paid = portfolio.items.find((entry) => entry.status === "active" && entry.tracking === "ads");
  const utm = portfolio.items.find((entry) => entry.status === "active" && entry.tracking === "utm");
  const other = portfolio.items.find((entry) => entry.status === "active" && entry.id !== paid?.id && entry.id !== utm?.id);
  expect(paid).toBeDefined();
  expect(utm).toBeDefined();
  expect(other).toBeDefined();
  for (const entry of [paid!, utm!, other!]) {
    await responseData(await page.request.patch("/api/v1/campaigns/" + entry.id, {
      headers: mutationHeaders(baseURL!), data: { version: entry.version, following: entry.id !== other!.id },
    }));
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/overview?" + period);
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Kampagner, jeg følger" }) });
  await expect(card.getByRole("link", { name: paid!.data.name })).toBeVisible();
  const paidLabel = paid!.metrics.attributedRoas != null ? "Tilskrevet ROAS" : paid!.funding === "grant_credit" ? "Grants-kredit" : "Annonceforbrug";
  await expect(card.getByRole("listitem").filter({ hasText: paid!.data.name }).getByText(paidLabel)).toBeVisible();
  await expect(card.getByRole("link", { name: utm!.data.name })).toBeVisible();
  const utmRow = card.getByRole("listitem").filter({ hasText: utm!.data.name });
  await expect(utmRow.getByText("Sessioner")).toBeVisible();
  const sessions = Number(utm!.metrics.sessions);
  expect(sessions).toBeGreaterThan(0);
  await expect(utmRow.getByText(new Intl.NumberFormat("da-DK").format(sessions), { exact: true })).toBeVisible();
  await expect(card.getByRole("link", { name: other!.data.name, exact: true })).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Administrér fulgte" })).toHaveAttribute("href", /\/campaigns.*following=true/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});

test("Datastatus vises kompakt ved problemer og skjules med fungerende kilder", async ({ page }) => {
  await page.goto("/overview?" + period);
  const dataHealth = page.getByText(/^Datastatus · /);
  await expect(dataHealth).toBeVisible();
  await dataHealth.click();
  await expect(page.getByRole("link", { name: "Google Ads", exact: true })).toBeVisible();

  await page.route("**/api/v1/overview?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: {
        ...body,
        data: {
          ...body.data,
          connections: body.data.connections.map((entry: { data: Record<string, unknown> }) =>
            ({ ...entry, data: { ...entry.data, status: "working", lastErrorCode: null } })),
          supportedFilters: { product: true, market: true, channel: true },
        },
      },
    });
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Dagens handlinger" })).toBeVisible();
  await expect(dataHealth).toHaveCount(0);
});

test("GA4-købsomsætning og manglende ordredata vises særskilt", async ({ page }) => {
  const missingRevenue = { value: null, observedSubtotal: null, unit: "DKK", status: "missing", reason: "missing_source" };
  const ga4Revenue = { ...missingRevenue, observedSubtotal: "1234.56", status: "partial", reason: "incomplete_source" };
  await page.route("**/api/v1/settings", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({ json: { data: { items: [{
      id: "revenue-layout-test", archivedAt: null, data: { kind: "layout", route: "overview", active: true, metrics: ["revenue"] },
    }] } } });
  });
  await page.route("**/api/v1/overview?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.metrics.revenue = missingRevenue;
    body.data.metrics.observedRevenue = ga4Revenue;
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/v1/economy/channels?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.business.revenue = missingRevenue;
    body.data.web.revenue = ga4Revenue;
    await route.fulfill({ response, json: body });
  });

  await page.goto("/overview?" + period);
  const revenue = page.getByRole("button", { name: "Nettoomsætning – vis datagrundlag" });
  await expect(revenue.getByText("Afventer ordredata")).toBeVisible();
  await expect(revenue.getByText(/Købsomsætning i GA4.*1\.234,56.*delsum/)).toBeVisible();
  await revenue.click();
  await expect(page.getByRole("dialog").getByText(/afventer ordre- og refusionsdata fra billetsystemet/)).toBeVisible();

  await page.goto("/budget?" + period);
  const tickets = page.locator("section").filter({ has: page.getByRole("heading", { name: "Registreret billetsalg" }) });
  const web = page.locator("section").filter({ has: page.getByRole("heading", { name: "Målt på hjemmesiden" }) });
  await expect(tickets.getByText("Afventer ordredata")).toBeVisible();
  await expect(tickets.getByRole("link", { name: "Se muligheder for ordreimport" })).toHaveAttribute("href", /\/connections\?/);
  await expect(web.getByText("Købsomsætning i GA4")).toBeVisible();
  await expect(web.getByText("Observeret delsum")).toBeVisible();
});
