import { createHash } from "node:crypto";
import { dateAdd } from "../src/domain/metrics";
import { recentDayTicketRule } from "../src/domain/audiences";
import { demoJourneyEvents, DEMO_JOURNEY_AS_OF, startJourneys } from "../src/domain/journeys-fixtures";
import { closeDatabase } from "../src/db/client";
import { readMode } from "../src/db/config";
import { publishSnapshot, readCoverage, readSearch } from "../src/db/facts";
import type { CanonicalFacts } from "../src/db/facts";
import { create, get, patch } from "../src/db/store";
import { forecastFor } from "../src/server/marketing";
import { seedKeywordFacts } from "../src/server/keywords";
import { demoPageCheck } from "../src/integrations/seo";
import { pageFindings, seoSearchComparison, type SeoCalendarAnalysis } from "../src/server/seo-checks";
import type { Fields } from "../src/server/contracts";

const asOf="2026-11-24T08:00:00.000Z";
const from="2026-07-01";
const to="2026-11-23";
export const seedId=(token:string)=>{
  const hash=createHash("sha256").update(`growth-2027-demo-v1:${token}`).digest("hex");
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
};
const campaigns=[
  {name:"Dagsbilletter · Search",source:"google_ads",externalId:"fixture-search",accountId:"demo-search",product:"day_ticket",market:"DK",channel:"Search",primary:"conversion",base:6172,confirmed:true,brand:"non-brand"},
  {name:"Sæsonbesøg · Meta",source:"meta",externalId:"fixture-social",accountId:"demo-social",product:"day_ticket",market:"DK",channel:"Social",primary:"consideration",base:2598,confirmed:true,brand:"unknown"},
  {name:"Forårskendskab · streaming",source:"streaming",externalId:"fixture-streaming",accountId:"demo-streaming",product:"day_ticket",market:"SE",channel:"Streaming",primary:"awareness",base:1250,confirmed:true,brand:"unknown"},
  {name:"Sæsonindsats · outdoor",source:"outdoor",externalId:"fixture-outdoor",accountId:"demo-outdoor",product:null,market:"DK",channel:"Outdoor",primary:null,base:840,confirmed:false,brand:"unknown"},
];
const additionalCampaigns=[
  {name:"Firmaarrangementer · Google",source:"google_ads",externalId:"fixture-b2b",accountId:"demo-b2b",channel:"google",product:"b2b",market:"DK",region:"Hovedstaden",primary:"conversion",status:"active"},
  {name:"Planlæg dit besøg · Grants",source:"google_ads",externalId:"fixture-grants",accountId:"demo-grants",channel:"google",product:"day_ticket",market:"DK",primary:"consideration",status:"active"},
];
const trackedCampaigns=[
  {name:"TV2 Play · Vinterbesøg",source:"ga4",channel:"other",otherChannel:"TV2 Play",tracking:"utm",utmSource:"tv2_play",utmMedium:"video",utmCampaign:"vinterbesoeg",product:"day_ticket",market:"DK",primary:"awareness",status:"active"},
  {name:"Vinteropslag · QR-kode",source:"ga4",channel:"other",otherChannel:"QR-kode",tracking:"utm",utmSource:"vinteropslag",utmMedium:"qr",utmCampaign:"vinterbilletter",product:"day_ticket",market:"DK",region:"Sjælland",primary:"conversion",status:"active"},
];
const legacyBudgetDescription="Det nuværende tempo ligger over planen for dagsbilletter. Gennemgå bindinger og den seneste komplette periode, før du gemmer et scenario.";
const legacyBudgetRecommendation="Prøv en budgetfordeling med et fast loft for Search og en reserveret binding.";
async function createSeed(kind:string,key:string,fields:Fields) {
  const id=seedId(key);
  if(await get(kind,id)) return;
  await create(kind,fields,{id,key:`demo-seed-v1:${key}`,actor:"fixture"});
}
async function seedBudgetAction() {
  const budget=await get("budget",seedId("budget-search"));
  if(!budget) return;
  const forecast=await forecastFor(budget,"demo");
  const explanation={
    description:[forecast.position.description,forecast.position.projection].filter(Boolean).join(" "),
    recommendation:forecast.position.recommendation,
    evidence:{source:"Google Ads · demonstrationsdata",from:budget.data.from,to:forecast.completeThrough,
      budget:forecast.budget,spend:forecast.spend,plannedToDate:forecast.plannedToDate,remainingBudget:forecast.remainingBudget,
      agreedExpenses:forecast.outstandingCommitments,projectedTotal:forecast.projectedTotal,currency:budget.data.currency},
  };
  const current=await get("action",seedId("action-0"));
  if(!current) {
    await createSeed("action","action-0",{
      ...explanation,title:"Budgetafvigelse på Search",status:"new",priority:"Høj",severity:"attention",score:30,
      origin:"rule",dueDate:"2026-11-26",type:"Budget",objectId:budget.id,objectRoute:"/budget",
    });
  } else if(!current.archivedAt) {
    const oldDescription=current.data.description===legacyBudgetDescription;
    const oldRecommendation=current.data.recommendation===legacyBudgetRecommendation;
    if(oldDescription || oldRecommendation) {
      await patch("action",current.id,current.version,{
        ...(oldDescription?{description:explanation.description}:{}),
        ...(oldRecommendation?{recommendation:explanation.recommendation}:{}),
        ...(oldDescription&&oldRecommendation?{evidence:explanation.evidence}:{}),
      },{actor:"fixture"});
    }
  }
}
async function seedFacts() {
  const existing=await readCoverage();
  const dayCount=Math.round((Date.parse(to)-Date.parse(from))/86400000)+1;
  const days=Array.from({length:dayCount},(_,i)=>dateAdd(from,i));
  for(const [index,campaign] of campaigns.entries()) {
    if(existing.some(item=>item.source===campaign.source && item.fields.fixture==="demo-v1")) continue;
    const missing=campaign.source==="google_ads"?["2026-11-04"]:campaign.source==="meta"?["2026-11-06"]:[];
    const media:NonNullable<CanonicalFacts["media"]>=days.flatMap((date,i)=>{
      if(missing.includes(date)) return [];
      const seasonal=(i*61+index*13)%1600;
      const wobble=(i%7-3)*110+(i>130?390:0);
      const cost=campaign.base+seasonal+wobble;
      const common={source:campaign.source,accountId:campaign.accountId,date,channel:campaign.channel,sourceTimezone:"Europe/Copenhagen",funding:"cash" as const,currency:"DKK",spend:`${cost}.${String(i%89).padStart(2,"0")}`,impressions:Math.round(cost*(index===0?15:27)+(i%8)*100),clicks:Math.round(cost*(index===0?.82:.26)+(i%4)*32),clickKind:index>1?"supplier_estimate":"link_click",product:campaign.product,market:campaign.market};
      return [{...common,externalId:`${campaign.externalId}/${date}`,campaignId:campaign.externalId,campaignName:campaign.name,grain:"campaign" as const}];
    });
    await publishSnapshot(campaign.source,{start:from,end:to},{media},{coverage:missing.length?"partial":"complete",missingDates:missing,observedAt:asOf,fields:{fixture:"demo-v1",providers:[campaign.source]}});
  }
  if(!existing.some(x=>x.source==="ticket_fixture"&&x.fields.fixture==="demo-v1")) {
    const business:NonNullable<CanonicalFacts["business"]>=days.flatMap((date,i)=>{
      const factor= i%7===4||i%7===5?1.22:0.94;
      const orders=Math.round((412+i%18*15+(i>132?138:0))*factor);
      const membership=Math.round((30+i%6*5)*factor);
      const shared={source:"ticket_fixture",accountId:"demo-tickets",date,currency:"DKK",market:"DK",sourceTimezone:"Europe/Copenhagen",taxBasis:"incl_tax",outcomeType:"business_actual" as const,grain:"product" as const};
      return [
        {...shared,externalId:`${date}/tickets`,product:"day_ticket",orders,revenue:String(orders*(176+i%6*5)),scans:Math.round(orders*.79)},
        {...shared,externalId:`${date}/annual`,product:"membership",orders:membership,revenue:String(membership*620),scans:0},
      ];
    });
    await publishSnapshot("ticket_fixture",{start:from,end:to},{business},{coverage:"complete",observedAt:asOf,fields:{fixture:"demo-v1",providers:["ticket_fixture"],definition:"synthetic_net_sales"}});
  }
}

async function seedWorkspaceFacts() {
  const version="demo-workspace-v2";
  const existing=await readCoverage();
  const days=Array.from({length:146},(_,i)=>dateAdd(from,i)).filter(date=>date<=to);
  for(const campaign of [...campaigns.slice(0,2),...additionalCampaigns]) {
    if(existing.some(item=>item.source===campaign.source && item.accountId===campaign.accountId && item.fields.fixture===version)) continue;
    const b2b=campaign.accountId==="demo-b2b";
    const grant=campaign.accountId==="demo-grants";
    const currency=grant?"USD":"DKK";
    const media=additionalCampaigns.some(row=>row.accountId===campaign.accountId)?
      days.map((date,i)=>({
        source:campaign.source,accountId:campaign.accountId,date,sourceTimezone:"Europe/Copenhagen",channel:"Search",
        campaignId:campaign.externalId,campaignName:campaign.name,grain:"campaign" as const,product:campaign.product,market:campaign.market,
        funding:grant?"grant" as const:"cash" as const,currency,spend:String(grant?95+i%9:780+i%7*13),
        impressions:grant?5500+i%41:3800+i%78,clicks:grant?651+i%22:52+i%13,clickKind:"link_click",
      })):[];
    const attribution=days.map((date,i)=>{
      const count=b2b?0:campaign.source==="meta"?15+i%8:31+i%12;
      return {source:campaign.source,accountId:campaign.accountId,date,sourceTimezone:"Europe/Copenhagen",campaignId:campaign.externalId,
        grain:"campaign" as const,conversionAction:"purchase",attributionWindow:campaign.source==="meta"?"7_dages_klik":"30_dages_klik",
        dateBasis:"conversion_date",count:String(count),value:String(count*(grant?28:196)),currency};
    });
    await publishSnapshot(campaign.source,{start:from,end:to,accountId:campaign.accountId},{media,attribution},
      {coverage:"complete",observedAt:asOf,fields:{fixture:version,providers:[campaign.source],definition:"synthetic_purchase"}});
  }
  if(!existing.some(item=>item.source==="ga4_fixture"&&item.fields.fixture===version)) {
    const common={source:"ga4_fixture",accountId:"demo-ga4",sourceTimezone:"Europe/Copenhagen",currency:"DKK"};
    const business=days.map((date,i)=>({...common,date,grain:"daily" as const,outcomeType:"observed_web" as const,
      sessions:7400+i%17*159,observedTransactions:410+i%14*19,observedRevenue:String((410+i%14*19)*220),orders:null,revenue:null,scans:null}));
    const webCampaigns=trackedCampaigns.flatMap((campaign,j)=>days.map((date,i)=>{
      const sessions=196+j*22+i%19*7;
      const purchases=10+j*6+i%7;
      return {...common,date,utmSource:campaign.utmSource,utmMedium:campaign.utmMedium,utmCampaign:campaign.utmCampaign,
        product:campaign.product,market:campaign.market,region:campaign.region??null,sessions,
        checkoutSessions:j===0?null:Math.ceil(sessions*.22),purchaseSessions:purchases-1,purchases,webRevenue:String(purchases*196)};
    }));
    await publishSnapshot("ga4_fixture",{start:from,end:to,accountId:"demo-ga4"},{business,webCampaigns},
      {coverage:"complete",observedAt:asOf,fields:{fixture:version,definition:"synthetic_ga4_session_utm"}});
  }
}
async function seedSeoFollowups() {
  const trafficPage = "https://www.akvarium.example/planlaeg-dit-besoeg";
  const property = "sc-domain:akvarium.example";
  const today = asOf.slice(0, 10);
  const since = dateAdd(today, -56);
  const through = dateAdd(today, -1);
  const version = "seo-followups-v1";
  if (!(await readCoverage()).some(row => row.source === "search_console" && row.fields.fixture === version)) {
    const search: NonNullable<CanonicalFacts["search"]> = Array.from({ length: 56 }, (_, index) => {
      const date = dateAdd(since, index);
      return { source: "search_console", accountId: property, property, externalId: `seo-followup:${date}`, date,
        sourceTimezone: "America/Los_Angeles", grain: "page", page: trafficPage, searchType: "web", quality: "partial",
        clicks: index < 28 ? 8 : 4, impressions: index < 28 ? 128 : 97, position: index < 28 ? "4.2" : "7.8" };
    });
    await publishSnapshot("search_console", { start: since, end: through, accountId: property }, { search },
      { coverage: "partial", observedAt: asOf, fields: { fixture: version } });
  }
  const search = seoSearchComparison(await readSearch({ source: "search_console", page: trafficPage, from: since, to: through }), asOf, property);
  const examples = [
    { key: "seo-followup-vinter", url: "https://www.akvarium.example/vinteroplevelser", taskType: "page_check", name: "Tjek af vintersiden" },
    { key: "seo-followup-aabent", url: "https://www.akvarium.example/aabningstider", taskType: "short_audit", name: "Tjek af siden med åbningstider" },
    { key: "seo-followup-trafik", url: trafficPage, taskType: "full_audit", name: "Søgetrafik til besøgssiden" },
  ] as const;
  for (const { key, url, taskType, name } of examples) {
    const observedAt = taskType === "full_audit" ? asOf : `${dateAdd(today, -2)}T08:00:00.000Z`;
    const http = demoPageCheck(url, observedAt);
    if (taskType === "short_audit") http.description = null;
    const result: SeoCalendarAnalysis = {
      id: seedId(key + "-result"), checkId: seedId(key), url, taskType, observedAt, demo: true,
      http, httpProblem: null, findings: pageFindings(http, taskType), indexing: null, indexingProblem: null,
      search: taskType === "full_audit" ? search : null,
    };
    await createSeed("seo_check", key, { name, url, taskType, scheduledDate: observedAt.slice(0, 10),
      completedDate: observedAt.slice(0, 10), status: "done", latestAnalysis: result });
    await createSeed("seo_check_result", key + "-result", result);
  }
  await createSeed("seo_check", "seo-followup-aarskort", { name: "Tidligere tjek af Årskort-siden",
    url: "https://www.akvarium.example/aarskort", taskType: "page_check", scheduledDate: dateAdd(today, -110), status: "done" });
}

async function seed() {
  if(readMode()!=="demo") throw new Error("Demodata kan kun installeres i APP_MODE=demo.");
  await seedFacts();
  await seedWorkspaceFacts();
  await seedKeywordFacts();
  await seedSeoFollowups();
  for(const campaign of campaigns) await createSeed("campaign",campaign.externalId,campaign);
  for(const campaign of additionalCampaigns) await createSeed("campaign",campaign.externalId,campaign);
  for(const campaign of trackedCampaigns) await createSeed("campaign",campaign.utmCampaign,campaign);
  const seeds:[string,string,Fields][]=[
    ["budget","budget-search",{name:"Search · Dagsbilletter",currency:"DKK",budget:"100000",from:"2026-11-12",to:"2026-12-11",channel:"Search",product:"day_ticket",market:"DK",commitments:[{name:"Forhåndsaftalt sæsonindsats",amount:"6000",includedInSpend:false}],identifiedSpend:"18000",addressableSpend:"8000",hypotheticalSaving:"1600",savingAssumptions:"Democase. En afgrænset indsats reduceres med 20 % af de påvirkelige 8.000 kr."}],
    ["budget","budget-social",{name:"Social · Løbende indsats",currency:"DKK",budget:"105000",from:"2026-11-12",to:"2026-12-11",channel:"Social",market:"DK",commitments:[]}],
    ["budget","budget-unmapped",{name:"Outdoor · Årskort",currency:"DKK",budget:"32000",from:"2026-11-12",to:"2026-12-11",channel:"Outdoor",product:"membership",commitments:[]}],
    ["seo_plan","seo-winter",{name:"Vinterferie · Landingsside",url:"https://www.akvarium.example/planlaeg-dit-besoeg",campaignStart:"2026-12-08",plannedDate:"2026-11-30",channels:["organic","ads"],market:"DK",product:"day_ticket",language:"da",contentStatus:"draft",verified:false}],
    ["seo_plan","seo-parking",{name:"Find vej og parkering",url:"https://www.akvarium.example/find-vej-og-parkering",campaignStart:"2027-02-01",plannedDate:"2026-12-19",channels:["organic","ads","combined","llm"],market:"DK",language:"da",contentStatus:"ready",verified:false}],
    ["seo_plan","seo-evergreen",{name:"Praktisk information · Varig side",url:"https://www.akvarium.example/billetter",campaignStart:"2026-12-20",plannedDate:"2026-10-25",publishedDate:"2026-10-29",channels:["organic","ads"],market:"DK",verified:true}],
    ["seo_check","seo-reminder-tickets",{name:"Tjek billetsiden",url:"https://www.akvarium.example/billetter",scheduledDate:"2026-11-24",taskType:"short_audit",status:"planned",product:"day_ticket",market:"DK",note:"Tjek titel og synlighed inden næste billetkampagne."}],
    ["seo_check","seo-reminder-parking",{name:"Gennemgå parkeringssiden",url:"https://www.akvarium.example/find-vej-og-parkering",scheduledDate:"2026-11-27",taskType:"full_audit",status:"planned"}],
    ["audience","audience-recent",{name:"Dagsbilletkøbere · 60 kalenderdage",rule:recentDayTicketRule,description:"Gennemgå om nylige købere skal undtages fra annoncer for tilsvarende dagsbilletter.",purpose:"marketing",channel:"ads",requireConsent:true}],
    ["audience","audience-member",{name:"Gyldigt Årskort",rule:{op:"condition",field:"validMembership",operator:"eq",value:true},purpose:"marketing",channel:"ads",requireConsent:true}],
    ["audience","audience-klaviyo-aarskort-300",{name:"Årskort købt eller fornyet · 300 dage",audienceSource:"klaviyo",rule:{op:"condition",field:"segment",operator:"eq",value:"fixture-aarskort-300"},channel:"ads",purpose:"marketing",requireConsent:true,description:"Klaviyo-segment til mulig eksklusion fra Årskort-annoncer."}],
    ["setting","campaign-template-tickets",{name:"Google B2C · Dagsbilletter",kind:"campaign_template",defaults:{channel:"google",accountKey:"b2c",source:"google_ads",product:"day_ticket",market:"DK",primary:"conversion",tracking:"ads"}}],
    ["setting","campaign-template-meta",{name:"Meta · Overvejelse",kind:"campaign_template",defaults:{channel:"meta",source:"meta",product:"day_ticket",market:"DK",primary:"consideration",tracking:"ads"}}],
    ["connection","connection-bigquery",{name:"BigQuery",provider:"bigquery",status:"not_configured",note:"Fem kandidatskemaer inspiceret read-only. Appens runtimeidentitet afventer.",requiredSources:["google_ads","meta"],config:{project:"demo-marketing-project",dataset:"marketing_mart",region:"EU"}}],
    ["connection","connection-google",{name:"Google Ads",provider:"google_ads",status:"partial",channel:"Search",coveredTo:"2026-11-23",source:"fixture",liveVerified:false,config:{googleAccounts:["1111111111","2222222222","4444444444"],grantAccounts:["4444444444"]}}],
    ["connection","connection-meta",{name:"Meta Ads",provider:"meta",status:"partial",channel:"Social",coveredTo:"2026-11-23",source:"fixture",liveVerified:false,config:{}}],
    ["connection","connection-gsc",{name:"Search Console",provider:"search_console",status:"not_configured",config:{property:"sc-domain:akvarium.example"}}],
    ["connection","connection-klaviyo",{name:"Klaviyo",provider:"klaviyo",status:"not_configured",config:{}}],
    ["connection","connection-tickets",{name:"Billetsystem",provider:"tickets",status:"configured",note:"Ordre-fixtures er indlæst i den separate demodatabase.",source:"fixture",liveVerified:false,config:{}}],
    ["setting","settings-profile",{name:"Personlig opsætning",kind:"preferences",displayName:"Ejer",theme:"light",density:"comfortable",timezone:"Europe/Copenhagen"}],
    ["setting","settings-categories",{name:"Kategorier",kind:"categories",products:[{id:"day_ticket",name:"Dagsbillet"},{id:"membership",name:"Årskort"},{id:"gift_card",name:"Gavekort"},{id:"b2b",name:"B2B"}],markets:[{id:"DK",name:"Danmark"},{id:"SE",name:"Sverige"}],channels:["Search","Social","Streaming","Outdoor"]}],
    ["context","weather-fixture",{name:"Ferieperiode i demonstrationsdata",date:"2026-11-14",kind:"season",note:"Syntetisk kalenderannotation.",source:"fixture"}],
  ];
  for(const [kind,key,fields] of seeds) await createSeed(kind,key,fields);
  await seedBudgetAction();
  for(const journey of startJourneys) await createSeed("journey",journey.id,{name:journey.graph.name,graph:journey.graph,prerequisites:journey.prerequisites,status:"draft",events:demoJourneyEvents,asOf:DEMO_JOURNEY_AS_OF});
  const profiles=Array.from({length:22},(_,index)=>{
    const day=dateAdd("2026-11-20",-index*8);
    const product=index%6===0?"gift_card":index%7===0?"b2b":index===4?undefined:"day_ticket";
    const order={id:`fixture-order-${index}`,at:`${day}T11:00:00.000Z`,status:"paid",amount:"500",currency:"DKK",
      lines:product?[{product,quantity:2,refundedQuantity:index===2?2:index===3?1:0,visitDate:index%4===0?null:"2026-12-03"}]:undefined,
      refunds:index===2?[{amount:"500"}]:index===3?[{amount:"200"}]:[],
    };
    return {id:`fixture-buyer-${index}`,market:index%5===0?"SE":"DK",geography:"fixture-region",orders:[order],
      visits:index%3===0?[{at:`${dateAdd(day,1)}T12:00:00.000Z`,verified:true}]:[],
      memberships:index%4===0?[{product:"membership",validFrom:day,validTo:"2027-12-31",status:"active"}]:[],
      consents:index%5===0?undefined:[{channel:"ads",purpose:"marketing",status:index%3===0?"denied":"granted",at:`${day}T11:00:00.000Z`},{channel:"email",purpose:"marketing",status:"granted",at:`${day}T11:00:00.000Z`}],segments:[],
    };
  });
  for(const profile of profiles) {
    const item=JSON.parse(JSON.stringify(profile)) as Fields;
    await createSeed("profile_fixture",String(profile.id),item);
  }
  for(let index=0;index<6;index++) {
    const id=`fixture-klaviyo-member-${index}`;
    await createSeed("profile_fixture",id,{
      id,market:"DK",orders:[],visits:[],memberships:[],segments:["fixture-aarskort-300"],
      consents:index===5?[]:[{channel:"ads",purpose:"marketing",status:index===4?"denied":"granted",at:asOf}],
    });
  }
  console.log("Demonstrationsdata klar. Forbindelser og eksterne handlinger er særskilt konfigureret.");
}
seed().catch(error=>{console.error(error instanceof Error?error.message:"Seed kunne ikke fuldføres.");process.exitCode=1;}).finally(closeDatabase);
