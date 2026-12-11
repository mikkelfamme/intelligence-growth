import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { APIResponse, Page, Response as PlaywrightResponse } from "@playwright/test";
import manifest from "../../package.json" with { type: "json" };

const period="from=2026-10-27&to=2026-11-23";
const open=(page:Page,path:string)=>page.goto(path+(path.includes("?")?"&":"?")+period);
async function payload(response:APIResponse|PlaywrightResponse) {
  expect(response.ok(),JSON.stringify(await response.json().catch(()=>({})))).toBeTruthy();
  return (await response.json()).data;
}
async function payloadFile(response:APIResponse) {
  expect(response.ok()).toBeTruthy();
  expect(response.headers()["content-disposition"]).toContain("attachment");
  return response.json();
}
async function records(page:Page,route:string) {
  return (await payload(await page.request.get("/api/v1/"+route))).items as {id:string;version:number;data:Record<string,unknown>}[];
}
function postFrom(page:Page,matcher:RegExp) {
  return page.waitForResponse(response=>matcher.test(new URL(response.url()).pathname)&&response.request().method()==="POST");
}
async function requireBrowserReply(page:Page,matcher:RegExp,button:string|RegExp) {
  const sent=postFrom(page,matcher);
  await page.getByRole("button",{name:button,exact:typeof button==="string"}).click();
  const reply=await sent;
  const parsed=await reply.json();
  expect(reply.ok(),JSON.stringify(parsed.error)).toBe(true);
  return parsed.data;
}
async function completed(page:Page,id:string,timeout=25_000) {
  return expect.poll(async()=>{
    const record=await payload(await page.request.get("/api/v1/jobs/"+id));
    return record.status==="failed"?record.error:record.status;
  },{timeout,intervals:[300,500,1000,2500]}).toBe("succeeded");
}

test("G50 viewport, tastatur og kontrast i begge temaer",async({browser})=>{
  for(const [label,width,height] of [["desktop",1440,900],["tablet",1024,768],["mobile",390,844]] as const){
    const context=await browser.newContext({viewport:{width,height},colorScheme:"light",reducedMotion:"reduce"});
    const page=await context.newPage();
    const errors:string[]=[];
    page.on("pageerror",error=>errors.push(error.message));
    await open(page,"/overview");
    await expect(page.getByRole("heading",{name:"Mit overblik",exact:true})).toBeVisible();
    await expect(page.getByText("Demonstrationsdata",{exact:true})).toBeVisible();
    await expect(page.getByRole("heading",{name:"Dagens handlinger",exact:true})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width+1);
    const metric=page.getByRole("button",{name:/ROAS.*vis datagrundlag/});
    await metric.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(metric).toBeFocused();
    await page.screenshot({path:"test-results/screens/"+label+".png",fullPage:true,animations:"disabled"});
    if(label==="desktop") {
      const rules=["color-contrast","button-name","label","link-name"];
      const light=await new AxeBuilder({page}).withRules(rules).analyze();
      expect(light.violations.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
      await page.getByRole("button",{name:"Skift til mørk visning"}).click();
      const dark=await new AxeBuilder({page}).withRules(rules).analyze();
      expect(dark.violations.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
      await page.screenshot({path:"test-results/screens/desktop-dark.png",animations:"disabled"});
    }
    expect(errors).toEqual([]);
    await context.close();
  }
});
test("G06 G12 G18 overblik, justering af budget og opfølgning",async({page})=>{
  await open(page,"/overview");
  await page.getByRole("link",{name:/Budgetafvigelse på Search/}).click();
  await expect(page).toHaveURL(/\/actions\?/);
  await expect(page.getByText("Det kan du gøre nu",{exact:true})).toBeVisible();
  const budget=(await records(page,"budgets")).find(r=>r.data.channel==="Search")!;
  await page.getByRole("link",{name:"Åbn budgetplanen",exact:true}).click();
  await expect(page).toHaveURL(url=>url.pathname==="/budget"&&url.searchParams.get("id")===budget.id&&url.searchParams.get("from")==="2026-10-27");
  const budgetDialog=page.getByRole("dialog");
  await expect(budgetDialog.getByText("Budgetstatus",{exact:true})).toBeVisible();
  await budgetDialog.getByText("Justér budgettet",{exact:true}).click();
  const budgetField=budgetDialog.getByRole("textbox",{name:"Budget for perioden",exact:true});
  const newBudget=Number(budget.data.budget)+5000;
  await budgetField.fill(String(newBudget));
  const budgetChange=page.waitForResponse(r=>new URL(r.url()).pathname===`/api/v1/budgets/${budget.id}`&&r.request().method()==="PATCH");
  await budgetDialog.getByRole("button",{name:"Gem nyt budget",exact:true}).click();
  expect(Number((await payload(await budgetChange)).data.budget)).toBe(newBudget);
  await page.reload();
  await budgetDialog.getByText("Justér budgettet",{exact:true}).click();
  await expect(budgetField).toHaveValue(String(newBudget));
  await open(page,"/actions?new=1");
  const title="Budgetbeslutning "+Date.now();
  await page.getByLabel("Titel",{exact:true}).fill(title);
  await page.getByRole("button",{name:"Gem",exact:true}).click();
  await expect.poll(async()=> (await records(page,"actions")).some(r=>r.data.title===title)).toBe(true);
  const action=(await records(page,"actions")).find(r=>r.data.title===title)!;
  await open(page,"/actions?id="+action.id);
  await page.getByText("Registrér beslutning og opfølgning",{exact:true}).click();
  await page.getByLabel("Valgt beslutning",{exact:true}).fill("Kontrollér forbruget efter justering");
  await page.getByLabel("Begrundelse",{exact:true}).fill("Sammenlign forbruget med planen i samme periode.");
  await page.getByLabel("Efter 14 dage").check();
  await page.getByLabel("Efter 30 dage").check();
  await requireBrowserReply(page,/actions\/[^/]+\/decision$/,"Gem beslutning");
  await page.reload();
  await expect(page.getByText(title,{exact:true}).last()).toBeVisible();
  expect((await records(page,"actions")).filter(r=>r.data.origin==="decision"&&r.data.objectId===action.id)).toHaveLength(2);
});
test("G13 G19 manglende opdeling, dokumenteret udgiftsændring og nettovirkning",async({page,baseURL})=>{
  const headers={Origin:baseURL!};
  const preview=await payload(await page.request.post("/api/v1/imports/preview",{headers,data:{kind:"media",source:"fixture-digital-without-product",filename:"social.csv",
    text:"externalId,date,accountId,channel,spend,currency,clicks\nno-product-2026-11-23,2026-11-23,fixture-meta,Social,73,DKK,3\n"}}));
  await payload(await page.request.post(`/api/v1/imports/${preview.id}/commit`,{headers,data:{}}));
  await open(page,"/overview?product=gift_card");
  await page.getByText(/^Datastatus · /).click();
  await expect(page.getByText("Opdeling efter produkt mangler i nogle kilder for perioden.")).toBeVisible();
  const view=await payload(await page.request.get(`/api/v1/overview?product=gift_card&${period}`));
  expect(view.metrics.spend).toMatchObject({value:null,status:"withheld"});
  const budget=(await records(page,"budgets")).find(row=>row.data.channel==="Search")!;
  await open(page,"/budget?id="+budget.id);
  await page.getByText("Gem en vurdering af dine udgifter",{exact:true}).click();
  await page.getByText("Redigér vurdering af forbrug",{exact:true}).click();
  await page.getByLabel("Observeret udgiftsændring",{exact:true}).fill("-5000");
  await page.getByLabel("Estimeret ændring i dækningsbidrag før marketing",{exact:true}).fill("-7000");
  const sourceInput=page.getByLabel("Kilde til udgiftsændringen",{exact:true});
  await sourceInput.clear();
  const save=page.getByRole("button",{name:"Gem forbrugsvurdering",exact:true});
  const reply=()=>page.waitForResponse(response=>response.url().endsWith("/api/v1/budgets/"+budget.id)&&response.request().method()==="PATCH");
  const rejected=reply();
  await save.click();
  expect((await rejected).status()).toBe(422);
  await sourceInput.fill("Afstemt syntetisk regnskab for november.");
  const accepted=reply();
  await save.click();
  const stored=await payload(await accepted);
  expect(stored.version).toBe(budget.version+1);
  expect(stored.data).toMatchObject({identifiedSpend:"18000",addressableSpend:"8000",hypotheticalSaving:"1600",observedSpendChange:"-5000",estimatedMarginChange:"-7000"});
  await page.reload();
  await page.getByText("Gem en vurdering af dine udgifter",{exact:true}).click();
  await expect(page.getByText("Afstemt syntetisk regnskab for november.",{exact:true})).toBeVisible();
  await expect(page.getByText(/-2\.000,00/)).toBeVisible();
  const report=await payload(await page.request.post("/api/v1/reports/generate",{
    headers:{Origin:new URL(page.url()).origin},
    data:{template:"budget",objectId:budget.id,scope:{from:"2026-11-12",to:"2026-11-23"}},
  }));
  const section=report.data.contents.sections.find((entry:{title:string})=>entry.title.startsWith("Økonomisk effekt"));
  expect(section.rows).toContainEqual(["Dokumenteret udgiftsbesparelse","5000","DKK"]);
  expect(section.rows).toContainEqual(["Ændring i dækningsbidrag efter marketing","-2000","DKK"]);
  expect(section.rows).toContainEqual(["Budgetversion",`${stored.version} · 2026-11-12 til 2026-12-11`,null]);
});
test("G20 G21 målgrupperegel, evaluering, eksport og lokal opfølgning",async({page})=>{
  const row=(await records(page,"audiences")).find(r=>String(r.data.name).includes("kalenderdage"))!;
  await open(page,"/audiences?id="+row.id);
  await expect(page.getByRole("heading",{name:"Segmentregel"})).toBeVisible();
  const value=page.getByLabel("Kalenderdage",{exact:true});
  await value.fill((await value.inputValue())==="61"?"60":"61");
  const updated=page.waitForResponse(r=>r.url().includes("/api/v1/audiences/")&&r.request().method()==="PATCH");
  await page.getByRole("button",{name:"Gem regel"}).click();
  expect((await updated).ok()).toBe(true);
  await expect(page.getByText("Målgruppereglen er gemt.")).toBeVisible();
  const evaluated=await requireBrowserReply(page,/audiences\/[^/]+\/evaluate$/,"Evaluér målgruppe");
  expect(evaluated.totalProfiles).toBeGreaterThan(10);
  expect(evaluated.count).toBeGreaterThan(0);
  const preview=await requireBrowserReply(page,/audiences\/[^/]+\/export-preview$/,"Forhåndsvis eksport");
  expect(["blocked","prepared","preview_blocked"]).toContain(preview.status);
  await page.getByRole("link",{name:"Opret opfølgning"}).click();
  await expect(page).toHaveURL(/\/actions\?.*audienceId=/);
  await expect(page.getByRole("dialog")).toBeVisible();
});
test("G24 G25 publiceringsdato, begge frister og separat teknisk kontrol",async({page})=>{
  const row=(await records(page,"seo/plans")).find(r=>String(r.data.name).includes("parkering"))!;
  await open(page,"/seo?id="+row.id);
  const input=page.getByRole("dialog").locator('input[name="campaignStart"]:visible').first();
  const day=(await input.inputValue())==="2027-02-03"?"2027-02-04":"2027-02-03";
  await input.fill(day);
  const change=await requireBrowserReply(page,/seo\/plans\/[^/]+\/calculate$/,"Forhåndsvis ændrede frister");
  const calculated=change.after??change;
  expect(calculated.channels.find((line:{channel:string})=>line.channel==="ads")?.minimum).toBe(day.endsWith("03")?"2027-01-31":"2027-02-01");
  expect(calculated.channels.find((line:{channel:string})=>line.channel==="llm")?.minimum).toBeNull();
  await expect(page.getByText("Anbefalet vindue",{exact:true}).first()).toBeVisible();
  const written=page.waitForResponse(r=>r.url().includes("/api/v1/seo/plans/")&&r.request().method()==="PATCH");
  await page.getByRole("button",{name:"Gem datoer"}).click();
  expect((await written).ok()).toBe(true);
  const job=await requireBrowserReply(page,/seo\/pages\/[^/]+\/check$/,"Teknisk kontrol");
  await completed(page,job.job_id);
  const info=await payload(await page.request.get("/api/v1/jobs/"+job.job_id));
  expect(JSON.stringify(info.result)).toMatch(/fixture|demo/);
});
test("G31–G38 gæsterejsesimulation, compiler og kladde med timeout",async({page})=>{
  const row=(await records(page,"journeys")).find(r=>String(r.data.name).includes("Praktisk information"))!;
  await open(page,"/message-flows?id="+row.id);
  await expect(page.getByRole("list",{name:"Forløbsgraf"})).toBeVisible();
  await page.getByRole("button",{name:"Redigér trin",exact:true}).click();
  const simulation=await requireBrowserReply(page,/journeys\/[^/]+\/simulate$/,"Simulér forløb");
  expect(simulation.valid).toBe(true);
  expect(JSON.stringify(simulation.runs)).toMatch(/refund/i);
  const compiled=await requireBrowserReply(page,/journeys\/[^/]+\/compile$/,"Kompilér til Klaviyo");
  expect(JSON.stringify(compiled)).toContain("2026-10-15");
  await page.getByLabel("Simulér timeout efter oprettelse").check();
  const timeout=postFrom(page,/journeys\/[^/]+\/deploy-draft$/);
  await page.getByRole("button",{name:"Opret testkladde",exact:true}).click();
  const first=await timeout;
  expect(JSON.stringify(await first.json())).toMatch(/unknown|afstem|draft/i);
  const reconcile=await requireBrowserReply(page,/journeys\/[^/]+\/reconcile$/,"Afstem kladdestatus");
  expect(JSON.stringify(reconcile)).toMatch(/reconciled|succeeded|draft/i);
});
test("G47 budgetrapport kan gemmes og hentes som PDF",async({page})=>{
  const budget=(await records(page,"budgets")).find(row=>row.data.channel==="Search")!;
  await open(page,"/reports?template=budget&objectId="+budget.id);
  await page.getByLabel("Rapporttitel").fill("Budget · " + Date.now());
  const report=await requireBrowserReply(page,/reports\/generate$/,"Generér og gem");
  expect(report.data.contents.dataMode).toBe("demo");
  expect(report.data.contents.sections.find((section:{title:string})=>section.title==="Budget og forbrug").columns).toContain("Skøn for hele perioden");
  const download=page.waitForEvent("download");
  await page.getByRole("link",{name:"PDF",exact:true}).click();
  expect((await download).suggestedFilename()).toMatch(/\.pdf$/);
});
test("rapportoprettelse tilbyder de aktive skabeloner",async({page,baseURL})=>{
  await open(page,"/reports?template=journey");
  const templates=page.getByLabel("Rapportskabelon");
  await expect(templates.getByRole("option")).toHaveText(["Personligt ugeoverblik","Budgetgennemgang","Kampagnegennemgang","SEO-status"]);
  await expect(page.getByText("Åbn en eksisterende gæsterejserapport under Gemte rapporter.")).toBeVisible();
  const obsolete=await page.request.post("/api/v1/reports/generate",{headers:{Origin:baseURL!},data:{template:"journey"}});
  expect(obsolete.status()).toBe(410);
});
test("G44 AI med klikbar evidens og lokal kladde",async({page})=>{
  await open(page,"/assistant");
  await page.getByLabel("Dit spørgsmål").fill("Hvilke forhold skal jeg prioritere i dag?");
  const result=await requireBrowserReply(page,/assistant\/query$/,"Stil spørgsmål");
  expect(result.provider).toBe("none");
  expect(result.observations.length).toBeGreaterThan(0);
  const referenced=result.evidence.find((x:{id:string})=>x.id===result.observations[0].evidenceIds[0]);
  await page.getByRole("button",{name:referenced.label,exact:true}).first().click();
  await expect(page.getByRole("link",{name:"Åbn datagrundlag"})).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Opret lokal handlingskladde"}).click();
  await expect(page.getByRole("link",{name:"Åbn gemt kladde"})).toBeVisible();
});
test("G11 G12 filtre, personligt layout, eksport og genindlæsning",async({page})=>{
  await open(page,"/overview");
  await page.getByRole("button",{name:"Ændr periode og filtre"}).click();
  const filter=page.getByRole("dialog");
  await filter.locator('input[name="from"]').fill("2026-11-12");
  await filter.locator('input[name="to"]').fill("2026-11-23");
  await filter.getByRole("button",{name:/Anvend|Vis periode/}).click();
  await expect(page).toHaveURL(/from=2026-11-12/);
  await page.getByRole("link",{name:"Kampagner",exact:true}).first().click();
  await page.getByRole("navigation",{name:/Visninger under Kampagner/}).getByRole("link",{name:"Funnel",exact:true}).click();
  await expect(page).toHaveURL(/funnel.*from=2026-11-12/);
  await page.getByRole("link",{name:"SEO og søgeord",exact:true}).click();
  await page.getByRole("navigation",{name:/Visninger under SEO og søgeord/}).getByRole("link",{name:"SEO-kalender",exact:true}).click();
  await expect(page).toHaveURL(/from=2026-11-12/);
  await page.getByRole("link",{name:"Økonomi",exact:true}).click();
  await expect(page).toHaveURL(/from=2026-11-12/);
  await page.getByRole("link",{name:"Mit overblik",exact:true}).click();
  await page.getByRole("button",{name:"Tilpas overblik"}).click();
  const editor=page.getByRole("dialog");
  const name="Browserlayout "+Date.now();
  await editor.getByLabel(/Navn på layout|Layoutnavn/i).fill(name);
  const save=postFrom(page,/settings$/);
  await editor.getByRole("button",{name:"Gem som nyt",exact:true}).click();
  const res=await save;
  expect(res.ok(),await res.text()).toBe(true);
  await page.keyboard.press("Escape");
  await page.reload();
  const saved=(await records(page,"settings")).find(row=>row.data.name===name);
  expect(saved?.data.metrics).toEqual(expect.arrayContaining(["roas","shopRevenue","storeVisits"]));
  await open(page,"/settings?section=export");
  await expect(page.getByRole("heading",{name:"Indstillinger",exact:true})).toBeVisible();
  const exported=await requireBrowserReply(page,/exports$/,"Opret JSON-eksport");
  await completed(page,exported.job_id);
  const link=page.getByRole("link",{name:"Hent JSON-eksport"});
  await expect(link).toBeVisible();
  const data=await payloadFile(await page.request.get((await link.getAttribute("href"))!));
  expect(JSON.stringify(data)).toContain(name);
});

test("G52 alle moduler kan åbnes uden browserfejl",async({page})=>{
  const modules=[["overview","Mit overblik"],["actions","Handlinger"],["campaigns","Kampagner"],["budget","Økonomi"],["audiences","Målgrupper"],["funnel","Funnel"],["seo","SEO-kalender"],["keywords","Søgeord"],["journeys","Købsrejser"],["assistant","AI-assistent"],["reports","Rapporter"],["connections","Data og forbindelser"],["settings","Indstillinger"]];
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.message));
  for(const [route,title] of modules) {
    const response=await open(page,"/"+route);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("heading",{name:title,exact:true})).toBeVisible();
    if(route==="overview") await expect(page.getByText("Version "+manifest.version,{exact:true})).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test("planlagt sidetjek åbner fra overblikket og den fælles søgning",async({page,baseURL})=>{
  const title="Kontrol af billetsiden "+Date.now();
  const headers={Origin:baseURL!};
  const check=await payload(await page.request.post("/api/v1/seo/checks",{
    headers,data:{name:title,url:"https://www.akvarium.example/billetter",scheduledDate:"2026-11-22",taskType:"short_audit",status:"planned"},
  }));
  await open(page,"/overview");
  const reminder=page.getByRole("link",{name:title,exact:true});
  await expect(reminder).toHaveAttribute("href",new RegExp("id="+check.id+".*kind=check"));
  await reminder.click();
  await expect(page.getByRole("dialog",{name:title})).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Åbn søgning"}).click();
  await page.getByRole("textbox",{name:"Søg efter modul eller registrering"}).fill(title);
  await page.getByRole("button",{name:title+" · SEO-kalender"}).click();
  await expect(page.getByRole("dialog",{name:title})).toBeVisible();
  const url=new URL(page.url());
  expect(url.searchParams.get("kind")).toBe("check");
  expect(url.searchParams.get("from")).toBe("2026-10-27");
  const report=await payload(await page.request.post("/api/v1/reports/generate",{
    headers,data:{template:"seo",objectId:check.id,scope:{from:"2026-11-12",to:"2026-11-23"}},
  }));
  expect(report.data.contents.sections.find((section:{title:string})=>section.title==="Sidetjek og analyser").rows)
    .toEqual([[title,"https://www.akvarium.example/billetter","2026-11-22","Kort SEO-analyse","Planlagt"]]);
  await payload(await page.request.post("/api/v1/seo/checks/"+check.id+"/archive",{headers,data:{version:check.version}}));
});

test("udgåede moduler kan ikke åbnes fra navigation, søgning eller deres gamle adresser",async({page})=>{
  await open(page,"/overview");
  await expect(page.getByRole("link",{name:/^(Eksperimenter|Mediemix|Scenarier)$/})).toHaveCount(0);
  const search=await payload(await page.request.get("/api/v1/search?q=holdout"));
  expect(search.items).toEqual([]);
  await page.getByRole("button",{name:"Åbn søgning"}).click();
  await page.getByRole("textbox",{name:"Søg efter modul eller registrering"}).fill("Mediemix");
  await expect(page.getByText("Ingen match for “Mediemix”.",{exact:true})).toBeVisible();
  for(const route of ["experiments","media-mix","scenarios"]) expect((await open(page,"/"+route))?.status()).toBe(404);
  for(const route of ["experiments","models","scenarios"]) expect((await page.request.get("/api/v1/"+route)).status()).toBe(404);
});

test("gamle publiceringsopgaver forsvinder fra daglig brug uden at slette arkivet",async({page,baseURL})=>{
  const headers={Origin:baseURL!};
  const marker=Date.now().toString();
  const plan=await payload(await page.request.post("/api/v1/seo/plans",{headers,data:{
    name:"Gammel publiceringsplan "+marker,url:"https://www.akvarium.example/billetter",campaignStart:"2026-11-25",plannedDate:"2026-11-24",channels:["organic"],
  }}));
  const action=await payload(await page.request.post("/api/v1/actions",{headers,data:{
    title:"Gammel publiceringsopgave "+marker,origin:"rule",type:"Publicering",objectId:plan.id,objectRoute:"/seo",
    status:"investigating",note:"Bevar min note i historikken.",
  }}));
  const recompute=await payload(await page.request.post("/api/v1/rules/recompute",{headers,data:{}}));
  await completed(page,recompute.job_id);
  expect((await records(page,"actions")).some(row=>row.id===action.id||row.data.objectId===plan.id)).toBe(false);
  expect((await page.request.get("/api/v1/actions/"+action.id)).status()).toBe(404);
  const history=await payload(await page.request.get("/api/v1/actions/"+action.id+"/history"));
  expect(history.items[0].data).toMatchObject({status:"investigating",note:"Bevar min note i historikken."});
  const search=await payload(await page.request.get("/api/v1/search?q="+marker));
  expect(search.items).toEqual([]);
  await open(page,"/overview");
  await expect(page.getByRole("heading",{name:"SEO-tjek",exact:true})).toBeVisible();
  await expect(page.getByText(action.data.title,{exact:true})).toHaveCount(0);
  await open(page,"/settings");
  await expect(page.getByRole("heading",{name:"Publiceringspolitik",exact:true})).toHaveCount(0);
  await open(page,"/seo?view=publication&new=1");
  await expect(page.getByRole("heading",{name:"Tidligere publiceringsplaner",exact:true})).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await open(page,"/seo?view=publication&id="+plan.id);
  await expect(page.getByRole("dialog",{name:plan.data.name})).toBeVisible();
});
