import { Temporal } from "@js-temporal/polyfill";
import { Amount, attributedMetrics, calendarDays, compareValues, comparisonPeriod, dateAdd, fundingGroup, mediaMetrics } from "../domain/metrics";
import type { Metric, Coverage, MediaRow, MetricScope } from "../domain/metrics";
import { budgetForecast, budgetForecastSchema, budgetScopeSchema } from "../domain/budget";
import { describeBudgetPosition } from "../domain/budget-position";
import { readClassification, summarizeFunnel } from "../domain/funnel";
import { campaignChannel, campaignChannels, externalMedia } from "../domain/campaigns";
import { seoDeadlines, seoDeadlineSchema } from "../domain/seo";
import { generateSignals, visibleActions } from "../domain/actions";
import { isRetiredAction } from "../domain/workspace-visibility";
import { readMedia, readBusiness, readCoverage, readAttribution, readSearch } from "../db/facts";
import { create, list } from "../db/store";
import type { RecordData } from "../db/store";
import { appAsOf, isoDay, localDay, scopeFor } from "./contracts";
import type { Scope,Fields } from "./contracts";
import { readActionSettings } from "./personalisation";
import { refreshCampaignReviews } from "./campaigns";
import { refreshSeoReminders } from "./seo-checks";
import { overviewAdAccount, overviewAdPerformance } from "./overview-performance";

export function recordName(row:RecordData):string {
  return String(row.data.title??row.data.name??row.kind);
}
const string=(value:unknown)=>typeof value==="string"?value:undefined;
type StoredMedia=Awaited<ReturnType<typeof readMedia>>[number];
type StoredBusiness=Awaited<ReturnType<typeof readBusiness>>[number];
type CoverageEntries=Awaited<ReturnType<typeof readCoverage>>;
function adaptMedia(rows:StoredMedia[],campaigns:RecordData[]):(Omit<StoredMedia, "funding"> & MediaRow)[] {
  const campaignsById=Map.groupBy(campaigns,campaign=>campaign.data.externalId);
  return rows.map(row=>{
    const mapping=campaignsById.get(row.campaignId)?.find(c=>{
      const start=string(c.data.validFrom??c.data.from);
      const end=string(c.data.validTo??c.data.to);
      return (!c.data.source || c.data.source===row.source)
        && (!c.data.accountId || c.data.accountId===row.accountId)
        && (!start || start<=row.date) && (!end || end>=row.date)
        && (c.data.origin!=="rule" || c.data.confirmed===true);
    });
    return {...row,clickDefinition:row.clickKind,product:string(mapping?.data.product)??row.product,
      market:string(mapping?.data.market)??row.market,funding:row.funding==="grant"?"grant_credit":"cash"};
  });
}
const dates=(from:string,to:string)=>{
  const span=Temporal.PlainDate.from(from).until(to).days;
  return Array.from({length:Math.max(0,span+1)},(_,index)=>dateAdd(from,index));
};
type CashScope=Scope & Pick<MetricScope,"accountId"|"funding">;
function relevantMedia(row:MediaRow,scope:CashScope) {
  // Unknown channel rows belong in classification and coverage validation, even
  // when they cannot be counted in the filtered KPI.
  return (!scope.channel||!row.channel||row.channel==="unknown"||row.channel===scope.channel)
    && (!scope.accountId||row.accountId===scope.accountId)
    && (!scope.currency||!row.currency||row.currency===scope.currency)
    && fundingGroup(row)===(scope.funding??"cash");
}
export function mediaCoverage(media:MediaRow[],coverage:CoverageEntries,scope:CashScope,required:string[]):Record<string,Coverage> {
  const eligible=media.filter(row=>relevantMedia(row,scope));
  const expected=dates(scope.from,scope.to);
  return Object.fromEntries(required.map(source=>{
    const rows=eligible.filter(row=>row.source===source);
    const sourceCoverage=coverage.filter(item=>item.source===source
      && (scope.accountId===undefined||item.accountId===scope.accountId||item.accountId==="all"));
    const coveredByDay=new Set(rows.filter(row=>row.spend!=null && !["partial","missing","stale","withheld"].includes(row.quality??"")).map(x=>x.date));
    const recent=sourceCoverage[0];
    const currentBasis=sourceCoverage.filter(item=>(!item.start||item.start<=scope.to) && (!item.end||item.end>=scope.from));
    const declaredGap=currentBasis.some(item=>item.missingDates.some(day=>day>=scope.from && day<=scope.to && !coveredByDay.has(day)));
    const newerFailed=Boolean(recent?.lastErrorCode&&recent.lastAttempt>recent.observedAt);
    let verdict:Coverage=!rows.length?"missing":declaredGap||expected.some(date=>!coveredByDay.has(date))?"partial":"complete";
    if((newerFailed||recent?.coverage==="stale")&&verdict==="complete") verdict="stale";
    return [source,verdict];
  }));
}
function requiredSources(mode:string,scope:CashScope,rows:MediaRow[],connections:RecordData[]) {
  const chosen=rows.filter(x=>relevantMedia(x,scope));
  if(mode==="demo"&&!scope.channel&&!scope.accountId&&scope.funding!=="grant_credit") return ["google_ads","meta","streaming","outdoor"];
  const recorded=new Set(chosen.map(x=>x.source));
  for(const connection of connections) {
    const cfg=connection.data.config as Fields|undefined;
    if(mode==="production" && (cfg?.activated===true||connection.data.required===true)
      && (!scope.channel||connection.data.channel===scope.channel)
      && (!scope.accountId||connection.data.accountId===scope.accountId)
      && Array.isArray(connection.data.requiredSources)) {
      for(const item of connection.data.requiredSources) if(typeof item==="string") recorded.add(item);
    }
  }
  return [...recorded];
}
export function businessMetric(rows:StoredBusiness[],field:"orders"|"revenue"|"scans"|"observedTransactions"|"observedRevenue",scope:Scope):Metric {
  const web=field.startsWith("observed");
  const unit=field==="revenue"||field==="observedRevenue"?scope.currency??"DKK":field==="scans"?"visits":"orders";
  const available=rows.filter(x=>x.outcomeType===(web?"observed_web":"business_actual") && (unit==="orders"||unit==="visits"||x.currency===unit));
  const dimensionNames=["product","market"] as const;
  const defined=(value:unknown)=>typeof value==="string"&&value!==""&&value!=="unknown";
  const relevant=available.filter(row=>dimensionNames.every(dimension=>!scope[dimension]||!defined(row[dimension])||scope[dimension]===row[dimension]));
  const unsupported=Boolean(scope.channel)||dimensionNames.some(dimension=>scope[dimension] && relevant.length && !relevant.some(row=>defined(row[dimension])));
  const partialDimension=dimensionNames.some(dimension=>scope[dimension] && relevant.some(row=>!defined(row[dimension])));
  const selected=relevant.filter(row=>dimensionNames.every(dimension=>!scope[dimension]||scope[dimension]===row[dimension]));
  const grains=new Map<string,StoredBusiness[]>();
  for(const row of selected) {
    const key=`${row.source}:${row.accountId}:${row.date}`;
    const group=grains.get(key)??[];
    group.push(row);
    grains.set(key,group);
  }
  const clean=[...grains.values()].flatMap(group=>{
    const total=group.filter(x=>!x.product&&!x.market);
    return total.length&&!scope.product&&!scope.market?total:group;
  });
  const sources=[...new Set(clean.map(x=>x.source))];
  const known=clean.filter(row=>row[field]!=null);
  const sum=known.reduce((total,row)=>total.plus(row[field]??0),new Amount(0)).toString();
  const partial=known.length>0&&(partialDimension||known.length!==clean.length||known.some(row=>row.quality!=="ok")||new Set(known.map(row=>row.date)).size<calendarDays(scope.from,scope.to)+1);
  const overlapped=sources.length>1 && new Set(clean.map(row=>row.date)).size<new Set(clean.map(row=>`${row.source}:${row.date}`)).size;
  const incompatibleTax=(field==="revenue"||field==="observedRevenue")&&new Set(known.map(row=>row.taxBasis)).size>1;
  const value=known.length&&!unsupported&&!partial&&!overlapped&&!incompatibleTax?sum:null;
  const reason=unsupported?"unsupported_dimension":overlapped?"overlapping_business_sources":incompatibleTax?"incompatible_tax_basis":partial?"incomplete_source":value===null?"missing_source":null;
  return {value,unit,sources,coverage:value!==null?"complete":partial?"partial":"missing",status:value!==null?"ok":unsupported||overlapped||incompatibleTax?"withheld":partial?"partial":"missing",numerator:value,denominator:null,reason,observedSubtotal:partial&&!overlapped&&!unsupported&&!incompatibleTax?sum:null};
}
function averagePurchaseValue(business: StoredBusiness[], scope: Scope): Metric {
  const rows = business.filter((row) => row.observedRevenue !== null && row.observedTransactions !== null && row.currency === (scope.currency ?? "DKK"));
  const sales = businessMetric(rows, "observedRevenue", scope);
  const purchases = businessMetric(rows, "observedTransactions", scope);
  const numerator = sales.value ?? sales.observedSubtotal ?? null;
  const denominator = purchases.value ?? purchases.observedSubtotal ?? null;
  const value = numerator !== null && denominator !== null && new Amount(denominator).gt(0)
    ? new Amount(numerator).div(denominator).toString() : null;
  const complete = value !== null && sales.coverage === "complete" && purchases.coverage === "complete";
  return { ...sales, value: complete ? value : null, observedSubtotal: complete ? null : value,
    status: value === null ? sales.status === "withheld" ? "withheld" : "missing" : complete ? "ok" : "partial",
    coverage: value === null ? "missing" : complete ? "complete" : "partial", numerator, denominator,
    reason: value === null && denominator === "0" ? "no_recorded_purchases" : sales.reason };
}
export async function scopeFacts(raw:unknown,mode:string,restriction:Pick<MetricScope,"accountId"|"funding">&{digitalOnly?:boolean}={}) {
  const asOf=appAsOf(mode);
  const scope=scopeFor(raw,asOf);
  const {digitalOnly,...metricsRestriction}=restriction;
  const cashScope:CashScope={...scope,...metricsRestriction,currency:scope.currency??"DKK"};
  const [data,business,coverage,campaigns,connections]=await Promise.all([
    readMedia({from:scope.from,to:scope.to,accountId:restriction.accountId}),
    readBusiness({from:scope.from,to:scope.to}),readCoverage(scope),list("campaign"),list("connection"),
  ]);
  const marketing=adaptMedia(digitalOnly?data.filter(row=>!externalMedia(row)):data,campaigns);
  const normalized=(campaignChannels as readonly string[]).includes(scope.channel??"");
  const media=normalized?marketing.map(row=>({...row,channel:campaignChannel(row)})):marketing;
  const required=requiredSources(mode,cashScope,media,connections).filter(source=>!digitalOnly||!externalMedia({source}));
  const cover=mediaCoverage(media,coverage,cashScope,required);
  const result=mediaMetrics(media,{...cashScope,funding:restriction.funding??"cash",requiredSources:required,coverage:cover});
  return {asOf,scope,media,business,coverage,campaigns,connections,required,cover,metrics:{
    ...result,orders:businessMetric(business,"orders",scope),revenue:businessMetric(business,"revenue",scope),scans:businessMetric(business,"scans",scope),
    observedTransactions:businessMetric(business,"observedTransactions",scope),observedRevenue:businessMetric(business,"observedRevenue",scope),
  }};
}

export async function forecastFor(budget:RecordData,mode:string,options:Fields={}) {
  const data=budget.data;
  const asOf=appAsOf(mode);
  const scope=budgetScopeSchema.parse(Object.fromEntries(Object.entries(data).filter(([,value])=>value!=null)));
  const from=String(data.from);
  const to=String(data.to);
  const yesterday=localDay(asOf).subtract({days:1}).toString();
  const requested=options.completeThrough===undefined?undefined:isoDay.parse(options.completeThrough);
  const through=[yesterday,to,...(requested?[requested]:[])].sort()[0];
  const position=(result:ReturnType<typeof budgetForecast>,completeThrough:string)=>describeBudgetPosition(result,{
    from,to,completeThrough,requestedThrough:through,currency:String(data.currency??"DKK"),
  });
  const commitments=Array.isArray(data.commitments)?data.commitments.map((c:Fields)=>({...c,includedInSpend:c.includedInSpend===true})):undefined;
  const settings=(await list("setting",{filters:{kind:"budget_policy"},limit:1}))[0]?.data;
  const base={...data,commitments,minCompleteDays:data.minCompleteDays??settings?.minCompleteDays};
  const financialFacts=["media","cash"].includes(scope.costType??"media");
  if(through<from || !financialFacts) {
    const scopeDebit={...scope};
    if (!financialFacts) delete scopeDebit.costType;
    const result=budgetForecast(budgetForecastSchema.parse({...base,spend:null,completeThrough:through,coverage:"missing",
      budgetScope:scope,spendScope:scopeDebit}));
    return {...result,position:position(result,through),coverage:"missing",moneyCurrency:data.currency,completeThrough:through,requestedThrough:through,
      scope:{...scope,from,to:through}};
  }
  const restriction={accountId:scope.accountId,funding:scope.funding??"cash"} as const;
  const entries=await scopeFacts({...scope,from,to:through},mode,restriction);
  const cashScope:CashScope={...entries.scope,...restriction,currency:scope.currency??"DKK"};
  const sourceGaps=entries.coverage.flatMap(entry=>entry.missingDates);
  const unsupported=entries.metrics.unsupported.length > 0;
  const completeBasis=entries.metrics.spend.status==="ok";
  let completeThrough=through;
  if(!completeBasis && !unsupported && entries.metrics.spend.status!=="stale") {
    const byDate=new Map<string,MediaRow[]>();
    for(const row of entries.media) {
      const current=byDate.get(row.date)??[];
      current.push(row);
      byDate.set(row.date,current);
    }
    const gap=dates(from,through).find((date)=>{
      const day={...cashScope,from:date,to:date};
      const rows=byDate.get(date)??[];
      const coverage=mediaCoverage(rows,entries.coverage,day,entries.required);
      return mediaMetrics(rows,{...day,requiredSources:entries.required,coverage}).spend.status!=="ok";
    });
    if(gap) completeThrough=dateAdd(gap,-1);
  }
  const usable=completeThrough<from||completeThrough===through?entries.metrics.spend:mediaMetrics(entries.media,{
    ...cashScope,to:completeThrough,requiredSources:entries.required,
    coverage:mediaCoverage(entries.media,entries.coverage,{...cashScope,to:completeThrough},entries.required),
  }).spend;
  const spendScope=unsupported?Object.fromEntries(Object.entries(scope).filter(([key])=>!entries.metrics.unsupported.includes(key as "product"|"market"|"channel"))):scope;
  const result=budgetForecast(budgetForecastSchema.parse({...base,spend:completeThrough<from?null:usable.value??usable.observedSubtotal??null,
    completeThrough,coverage:completeThrough<from?"missing":usable.coverage,budgetScope:scope,spendScope}));
  return {...result,position:position(result,completeThrough),moneyCurrency:data.currency,coverage:entries.metrics.spend.coverage,projectionCoverage:usable.coverage,
    metrics:entries.metrics.spend,scope:{...scope,from,to:through},completeThrough,requestedThrough:through,
    missingSourceDates:[...new Set(sourceGaps)].filter(date=>date>=from&&date<=through),identifiedSpend:result.observedSpend,
    affectableSpend:null,hypotheticalSavings:null,documentedSavings:null};
}
export function calculatePage(row:RecordData,asOf:string,overrides:Fields={}) {
  return seoDeadlines(seoDeadlineSchema.parse({...row.data,...overrides,asOf}));
}
export async function overview(raw:unknown,mode:string) {
  const [result,reviewIds,seoReminderIds]=await Promise.all([
    scopeFacts(raw,mode,{digitalOnly:true}),refreshCampaignReviews(mode),refreshSeoReminders(mode),
  ]);
  const {scope,asOf,metrics,media,business,coverage,connections}=result;
  const comparison=comparisonPeriod(scope,scope.compareFrom&&scope.compareTo?"manual":scope.comparison??"previous",scope.compareFrom&&scope.compareTo?{from:scope.compareFrom,to:scope.compareTo}:undefined);
  const comparedScope={...scope,from:comparison.from,to:comparison.to};
  const account=overviewAdAccount(scope,mode);
  const [prior,attribution,priorAttribution,shop,priorShop]=await Promise.all([
    scopeFacts(comparedScope,mode,{digitalOnly:true}),
    account?readAttribution({from:scope.from,to:scope.to,accountId:account.id}):[],
    account?readAttribution({...comparison,accountId:account.id}):[],
    readBusiness({from:scope.from,to:scope.to,source:"ga4_shop"}),
    readBusiness({...comparison,source:"ga4_shop"}),
  ]);
  const performance=overviewAdPerformance(media,attribution,scope,mode);
  const priorPerformance=overviewAdPerformance(prior.media,priorAttribution,comparedScope,mode);
  const performanceMetrics=(data:typeof performance,rows:StoredBusiness[],shopRows:StoredBusiness[],range:Scope)=>({
    roas:data.roas,attributedValue:data.attributedValue,storeVisits:data.storeVisits,
    averagePurchaseValue:averagePurchaseValue(rows,range),
    shopRevenue:businessMetric(shopRows,"observedRevenue",range),shopPurchases:businessMetric(shopRows,"observedTransactions",range),
  });
  const overviewMetrics={...metrics,...performanceMetrics(performance,business,shop,scope)};
  const comparisonMetrics={...prior.metrics,...performanceMetrics(priorPerformance,prior.business,priorShop,comparedScope)};
  const day=localDay(asOf).toString();
  const [actions,budgets,checks,notes,personalNotes,context]=await Promise.all([
    list("action"),list("budget"),list("seo_check",{filters:{status:"planned"},sort:{field:"scheduledDate",direction:"asc"}}),list("daily_note",{filters:{date:day}}),
    list("setting",{filters:{kind:"daily_note",date:day}}),list("context"),
  ]);
  const available=(r:RecordData)=>Object.entries({product:scope.product,channel:scope.channel,market:scope.market}).every(([key,val])=>!val||!r.data[key]||val===r.data[key]);
  const actionRecords=actions.filter(available).filter(row=>row.data.rule!=="journey_delivery" && !isRetiredAction(row.data)
    && (row.data.rule!=="campaign_review" || reviewIds.has(row.id))
    && (row.data.rule!=="seo_check_due" || seoReminderIds.has(row.id))).map(row=>({
    row,
    state:string(row.data.status??row.data.state),
    dueDate:string(row.data.dueDate),
    snoozedUntil:string(row.data.snoozedUntil),
    score:typeof row.data.score==="number"?row.data.score:typeof row.data.priority==="number"?row.data.priority:undefined,
  })).filter(item=>!["afsluttet","afvist","done","udført"].includes(item.state??""));
  const ranked=visibleActions(actionRecords,asOf,5).map(item=>item.row);
  const allowedBudgets=budgets.filter(available).filter(row=>!externalMedia(row.data)&&String(row.data.from)<=scope.to&&String(row.data.to)>=scope.from).slice(0,6);
  const budgetPreview=await Promise.all(allowedBudgets.map(async row=>({...row,data:{...row.data,
    forecast:await forecastFor(row,mode,{completeThrough:scope.to}),forecastName:recordName(row),
  }})));
  budgetPreview.sort((a,b)=>new Amount(b.data.forecast.paceRatio??-1).cmp(a.data.forecast.paceRatio??-1));
  const selectedBudget=budgetPreview[0];
  const seoPreview=checks.map(row=>({...row,data:{...row.data,target:row.data.scheduledDate}}));
  const mediaByDate=Map.groupBy(media,row=>row.date);
  const businessByDate=Map.groupBy(business,row=>row.date);
  const daily=dates(scope.from,scope.to).map(date=>{
    const cutoff={...scope,from:date,to:date};
    const m=mediaMetrics(mediaByDate.get(date)??[],{...cutoff,currency:scope.currency??"DKK",funding:"cash",requiredSources:result.required});
    const dayRows=businessByDate.get(date)??[];
    const revenue=businessMetric(dayRows,"revenue",cutoff);
    const orders=businessMetric(dayRows,"orders",cutoff);
    const observedRevenue=businessMetric(dayRows,"observedRevenue",cutoff);
    const observedTransactions=businessMetric(dayRows,"observedTransactions",cutoff);
    return {date,spend:m.spend.value??m.spend.observedSubtotal??null,spendStatus:m.spend.status,revenue:revenue.value,orders:orders.value,
      clicks:m.clicks.value??m.clicks.observedSubtotal??null, impressions:m.impressions.value??m.impressions.observedSubtotal??null,
      roas:performance.trend.get(date)??null,observedRevenue:observedRevenue.value??observedRevenue.observedSubtotal??null,observedTransactions:observedTransactions.value};
  });
  function calendarContext(period:{from:string;to:string}) {
    const days=dates(period.from,period.to);
    const relevant=context.filter(row=>typeof row.data.date==="string"&&row.data.date>=period.from&&row.data.date<=period.to);
    const weekdayCounts=Array.from({length:7},(_,index)=>days.filter(date=>Temporal.PlainDate.from(date).dayOfWeek===index+1).length);
    const open=new Map(relevant.filter(item=>typeof item.data.isOpen==="boolean").map(item=>[String(item.data.date),item.data.isOpen]));
    return {
      weekdayCounts,openingDays:days.every(date=>open.has(date))?[...open.values()].filter(Boolean).length:null,
      holidays:relevant.filter(row=>row.data.kind==="holiday"),
      events:relevant.filter(row=>row.data.kind==="event"),
    };
  }
  return {
    asOf,period:{from:scope.from,to:scope.to},scope,comparison,comparisonMetrics,
    comparisonContext:{current:calendarContext(scope),prior:calendarContext(comparison)},
    changes:Object.fromEntries(["spend","orders","revenue","observedRevenue","observedTransactions","cpm","ctr","cpc","clicks","impressions",
      "roas","attributedValue","averagePurchaseValue","shopRevenue","shopPurchases"].map(key=>{
      const values=overviewMetrics as Record<string,unknown>;
      const previous=comparisonMetrics as Record<string,unknown>;
      if(["roas","attributedValue"].includes(key)&&JSON.stringify(performance.basis)!==JSON.stringify(priorPerformance.basis)) return [key,null];
      return [key,compareValues((previous[key] as Metric).value,(values[key] as Metric).value)];
    })),
    metrics:overviewMetrics,adPerformance:{basis:performance.basis,label:performance.basisLabel,isPurchase:performance.isPurchase,
      matchedDays:performance.matchedDays,expectedDays:performance.expectedDays},daily,
    actions:ranked,budgets:budgetPreview,forecast:selectedBudget?{...selectedBudget.data.forecast,budgetId:selectedBudget.id,budgetName:selectedBudget.data.forecastName}:null,seo:seoPreview,connections,notes:[...notes,...personalNotes],context:context.filter(row=>String(row.data.date)>=scope.from&&String(row.data.date)<=scope.to),
    sourceCoverage:coverage.slice(0,12),supportedFilters:{product:!metrics.unsupported.includes("product"),market:!metrics.unsupported.includes("market"),channel:!metrics.unsupported.includes("channel")},
    incompleteDay:scope.to>=localDay(asOf).toString(),
  };
}
export async function funnelOverview(raw:unknown,mode:string) {
  const {scope,media,campaigns,metrics}=await scopeFacts(raw,mode);
  const classification=campaigns.flatMap(row=>{
    try {
      return [readClassification(row.data,String(row.data.externalId??row.id))];
    } catch {
      // Historical records may predate the field contract. They remain visible as unclassified.
      return [];
    }
  });
  const selected=media.filter(row=>(!scope.product||scope.product===row.product)&&(!scope.market||scope.market===row.market)&&(!scope.channel||scope.channel===row.channel));
  const [settings,categories]=await Promise.all([
    list("setting",{filters:{kind:"funnel_targets"}}),list("setting",{filters:{kind:"category",dimension:"funnel"}}),
  ]);
  const selectedTargets=settings.find(item=>item.data.market===scope.market)??settings.find(item=>!item.data.market);
  const result=summarizeFunnel(selected,classification,(selectedTargets?.data.targets??{}) as Parameters<typeof summarizeFunnel>[2]);
  const cash=result.groups.find(entry=>entry.funding==="cash"&&entry.currency===(scope.currency??"DKK"));
  const stageNames=Object.fromEntries(categories.filter(item=>typeof item.data.value==="string").map(item=>[item.data.value,item.data.name]));
  const allocation=Object.fromEntries((cash?.stages??[]).map((stage)=>[stage.role,{
    ...stage,label:stageNames[stage.role],sharePercent:metrics.coverage==="complete"?stage.sharePercent:null,
    coverage:metrics.coverage,
  }]));
  return {...result,allocation,stageNames,scope,unsupported:metrics.unsupported,coverage:metrics.coverage,campaigns};
}
const actionRoutes:Record<string,string>={
  budget_overrun:"/budget",unclassified_spend:"/campaigns",source_quality:"/connections",
  audience_unknown:"/audiences",
};
export async function recomputeActions(mode:string) {
  const asOf=appAsOf(mode);
  const [budget,connections,audiences,ruleSettings]=await Promise.all(
    ["budget","connection","audience","setting"].map(kind=>list(kind)),
  );
  const forecasts=await Promise.all(budget.filter(row=>!externalMedia(row.data)).map(async row=>{
    const forecast=await forecastFor(row,mode);
    return {id:row.id,title:recordName(row),budget:String(row.data.budget),currency:String(row.data.currency),from:String(row.data.from),to:String(row.data.to),
      projectedTotal:forecast.projectedTotal,description:[forecast.position.description,forecast.position.projection].filter(Boolean).join(" "),
      recommendation:forecast.position.recommendation};
  }));
  const [campaignReviews,seoReminders]=await Promise.all([refreshCampaignReviews(mode),refreshSeoReminders(mode)]);
  const settings=readActionSettings(ruleSettings);
  const signals=generateSignals({
    asOf,budgets:forecasts,
    sources:connections.map(row=>({id:row.id,title:recordName(row),status:String(row.data.status??"not_configured"),latestDate:string(row.data.coveredTo),definitionChanged:row.data.errorCode==="schema_changed"})),
    audiences:audiences.map(row=>({id:row.id,title:recordName(row),unknown:Number(row.data.unknown??0),total:Number(row.data.totalProfiles??0)})),
  },settings);
  for(const signal of signals) {
    const found=await list("action",{filters:{signalKey:signal.key},includeArchived:true,limit:1});
    if(found.length) continue;
    await create("action",{...signal,description:signal.issue,status:signal.state,
      objectRoute:actionRoutes[signal.rule],signalKey:signal.key},{key:signal.key,actor:"worker"});
  }
  return {signals:signals.length+campaignReviews.size+seoReminders.size,asOf};
}
export async function metricBreakdown(raw:unknown,mode:string) {
  const current=await scopeFacts(raw,mode);
  const {scope,media}=current;
  const wantedDimensions=Boolean(scope.product||scope.market||scope.channel);
  const searchRowLimit=100_000;
  const [attribution,search]=await Promise.all([
    readAttribution(scope),wantedDimensions?[]:readSearch({...scope,limit:searchRowLimit},{lookAhead:true}),
  ]);
  const scopedCampaigns=new Set(media.filter(row=>row.campaignId
    && (!scope.product||scope.product===row.product)
    && (!scope.market||scope.market===row.market)
    && (!scope.channel||scope.channel===row.channel)
  ).map(row=>JSON.stringify([row.source,row.accountId,row.campaignId,row.date])));
  const scoped=attribution.filter(row=>wantedDimensions
    ? row.campaignId && scopedCampaigns.has(JSON.stringify([row.source,row.accountId,row.campaignId,row.date])) : true);
  const byDefinition=new Map<string,typeof scoped>();
  for(const row of scoped) {
    const key=JSON.stringify([row.source,row.accountId,row.metric,row.conversionAction??null,row.attributionWindow,row.dateBasis,row.currency??null]);
    const group=byDefinition.get(key)??[];
    group.push(row);
    byDefinition.set(key,group);
  }
  const expectedDays=dates(scope.from,scope.to).length;
  const platformAttribution=[...byDefinition.values()].map(rows=>{
    const first=rows[0];
    const byDay=new Map<string,typeof rows>();
    for(const row of rows) {
      const group=byDay.get(row.date)??[];
      group.push(row);
      byDay.set(row.date,group);
    }
    const selected=[...byDay.values()].flatMap(group=>{
      const total=wantedDimensions?[]:group.filter(row=>!row.campaignId);
      return total.length?total:group;
    });
    const coverage:Coverage=byDay.size<expectedDays
      || selected.some(row=>row.quality==="partial"||row.quality==="missing")?"partial"
      : selected.some(row=>row.quality==="stale")?"stale":"complete";
    const scopedCash:CashScope={...scope,accountId:first.accountId,funding:"cash"};
    const spend=mediaMetrics(media,{...scopedCash,source:first.source,requiredSources:[first.source],
      coverage:mediaCoverage(media,current.coverage,scopedCash,[first.source])}).spend;
    const selection={source:first.source,action:first.conversionAction??first.metric,window:first.attributionWindow,dateBasis:first.dateBasis};
    const result=attributedMetrics(spend,selected.map(row=>({...selection,conversions:row.count,value:row.value,
      currency:row.currency??"unknown",coverage})),selection);
    return {...result,accountId:first.accountId,metric:first.metric,coverage};
  });
  return {scope,attribution:scoped,platformAttribution,
    attributionStatus:wantedDimensions&&!scoped.length&&attribution.length?"unsupported_dimension":null,
    search:search.slice(0,searchRowLimit),searchStatus:wantedDimensions?"unsupported_dimension":null,searchLimited:search.length>searchRowLimit,
    coverage:current.coverage,metrics:current.metrics};
}
/** Dagsserier til »I dag«: samme opgørelse som overblikkets graf, uden tilskrivning. */
export function dailyFacts(result:Awaited<ReturnType<typeof scopeFacts>>,from:string,to:string) {
  const mediaByDate=Map.groupBy(result.media,row=>row.date);
  const businessByDate=Map.groupBy(result.business,row=>row.date);
  return dates(from,to).map(date=>{
    const cutoff={...result.scope,from:date,to:date};
    const m=mediaMetrics(mediaByDate.get(date)??[],{...cutoff,currency:result.scope.currency??"DKK",funding:"cash",requiredSources:result.required});
    const dayRows=businessByDate.get(date)??[];
    const value=(metric:Metric)=>metric.value??metric.observedSubtotal??null;
    const revenue=businessMetric(dayRows,"revenue",cutoff), observedRevenue=businessMetric(dayRows,"observedRevenue",cutoff);
    const orders=businessMetric(dayRows,"orders",cutoff), observedTransactions=businessMetric(dayRows,"observedTransactions",cutoff);
    return {date,spend:value(m.spend),clicks:value(m.clicks),impressions:value(m.impressions),
      revenue:revenue.value??observedRevenue.value??null,orders:orders.value??observedTransactions.value??null,
      revenueSource:revenue.value!=null?"orders":observedRevenue.value!=null?"ga4":null};
  });
}
