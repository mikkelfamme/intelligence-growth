import { z } from "zod";
import { readAttribution, readMedia, readWebCampaigns, type WebCampaignFact } from "../db/facts";
import { archive, create, fingerprint, get, list, restore, type RecordData } from "../db/store";
import { generateCampaignIdeas, type CampaignIdea } from "../domain/campaign-ideas";
import { campaignAccounts, campaignChannel, campaignStatuses, channelLabels, externalMedia } from "../domain/campaigns";
import { workspaceCampaignAccounts } from "../config/workspace";
import { allocateFunnel, funnelRoles, readClassification, type FunnelRole } from "../domain/funnel";
import { Amount, attributedMetrics, dateAdd, mediaMetrics, selectCampaignDetailRows, type Metric } from "../domain/metrics";
import { AppError, appAsOf, fieldsSchema, localDay, scopeFor, type Fields, type Scope } from "./contracts";
import { keywordResearch } from "./keywords";

type MediaFact = Awaited<ReturnType<typeof readMedia>>[number];
type AttributionFact = Awaited<ReturnType<typeof readAttribution>>[number];
type Account = ReturnType<typeof campaignAccounts>[number];
type Status = typeof campaignStatuses[number] | "unknown";
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const lower = (value: unknown) => text(value)?.toLocaleLowerCase("da-DK");
const observed = (row: {quality?: string}) => !["missing","withheld","not_applicable"].includes(row.quality ?? "");
const partial = (row: {quality?: string;coverage?: string}) => row.quality !== "ok" || row.coverage !== "complete";
const value = (metric: {value: string | null;observedSubtotal?: string | null}) => metric.value ?? metric.observedSubtotal ?? null;
const mediaKey = (row: Pick<MediaFact,"source"|"accountId"|"campaignId">) => JSON.stringify([row.source,row.accountId,row.campaignId]);
const utmKey = (row: {utmSource?: unknown;utmMedium?: unknown;utmCampaign?: unknown}) => JSON.stringify([row.utmSource,row.utmMedium,row.utmCampaign]);
const providerKey = (row: {source: string;accountId: string}) => JSON.stringify([row.source,row.accountId]);
const sourceLabels: Record<string,string> = {google_ads:"Google Ads", meta:"Meta Ads", microsoft_ads:"Bing Ads", openai_ads:"OpenAI Ads", ga4:"GA4 · UTM", manual:"Manuel registrering"};
const articleSource = (source: string) => sourceLabels[source] ?? source.replace(/^import:/,"Import · ");
const filterSchema = z.object({
  accountId: z.string().max(240).optional(), region: z.string().max(240).optional(), q: z.string().max(240).optional(),
  tracking: z.enum(["ads","utm"]).optional(), stage: z.enum(["awareness","consideration","conversion","retention","unknown"]).optional(),
  status: z.enum([...campaignStatuses,"unknown"]).optional(), following: z.enum(["true","false"]).optional(),
});

function byKey<T>(items: T[], keyOf: (item: T) => string) {
  const groups = new Map<string,T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key,group);
  }
  return groups;
}

function uuidFor(key: string) {
  const hash = fingerprint(key);
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
}
function accountFor(id: string | undefined, accounts: Account[]) {
  if (id === "demo-search") return accounts.find(account=>account.role==="primary");
  if (id === "demo-b2b") return accounts.find(account=>account.accountKey==="b2b") ?? accounts.find(account=>account.role==="standard");
  if (id === "demo-grants") return accounts.find(account=>account.role==="grants");
  return accounts.find(account=>account.accountId===id) ?? workspaceCampaignAccounts.find(account=>account.accountId===id);
}
function hasMediaIdentity(data: Fields, row: MediaFact) {
  return data.externalId === row.campaignId && (!data.source || data.source === row.source)
    && (!data.accountId || data.accountId === row.accountId);
}
function withinDates(data: Fields, date: string) {
  const start=text(data.validFrom??data.from);
  const end=text(data.validTo??data.to);
  return (!start || date>=start) && (!end || date<=end);
}
function preferredCampaign(fact: MediaFact, records: RecordData[]) {
  const specificity = (row: RecordData) => Number(Boolean(row.data.source))+Number(Boolean(row.data.accountId));
  return records.filter(row=>row.data.tracking!=="utm"&&hasMediaIdentity(row.data,fact)&&withinDates(row.data,fact.date))
    .sort((a,b)=>specificity(b)-specificity(a)
      || String(b.data.validFrom??b.data.from??"").localeCompare(String(a.data.validFrom??a.data.from??""))
      || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]?.id;
}
function classification(data: Fields, id: string) {
  try { return readClassification(data,text(data.externalId)??id); }
  catch { return undefined; }
}

async function catalogue(media: MediaFact[]) {
  const all = await list("campaign",{limit:5000,includeArchived:true});
  const identity = new Map<string,MediaFact>();
  for(const row of media) {
    if (!row.campaignId || externalMedia(row) || !observed(row)) continue;
    const key = mediaKey(row);
    const known = identity.get(key);
    if (!known || row.date >= known.date) identity.set(key,row);
  }
  // Preserve archived campaigns and manual campaign settings across refreshed datasets.
  const registered = byKey(all,row=>String(row.data.externalId??""));
  for (const [key,row] of identity) {
    if ((registered.get(row.campaignId!)??[]).some(record=>hasMediaIdentity(record.data,row))) continue;
    const id = uuidFor("campaign-fact:" + key);
    try {
      const record = await create("campaign",{
        name: row.campaignName??row.campaignId, source: row.source, externalId: row.campaignId, accountId: row.accountId,
        channel: row.channel, product: row.product, market: row.market, tracking:"ads", imported:true,
      },{id,actor:"source"});
      all.push(record);
    } catch (error) {
      const known=await get("campaign",id);
      if (!known) throw error;
      if (!all.some(row=>row.id===id)) all.push(known);
    }
  }
  return all.filter(row=>!row.archivedAt&&!externalMedia(row.data));
}

function latestStatus(data: Fields, today: string, latest: MediaFact[]) {
  const explicit = campaignStatuses.find(status=>status===data.status);
  const start = text(data.validFrom??data.from);
  const end = text(data.validTo??data.to);
  if (end && end<today) return {status:"ended" as Status,statusBasis:"dates"};
  if (start && start>today) return {status:"planned" as Status,statusBasis:"dates"};
  if (explicit) return {status:explicit,statusBasis:"manual"};
  if (latest.some(row=>withinDates(data,row.date) && observed(row) && (Number(row.spend)>0 || (row.impressions??0)>0))) {
    return {status:"active" as Status,statusBasis:"recent_activity"};
  }
  return {status:"unknown" as Status,statusBasis:"unknown"};
}

function aggregate<T>(rows: T[], field: (row: T) => string | number | null | undefined) {
  const values = rows.flatMap(row=>{
    const value=field(row);
    return value==null?[]:[value];
  });
  return values.length ? values.reduce<InstanceType<typeof Amount>>((sum,item)=>sum.plus(item),new Amount(0)).toString() : null;
}
const attributionKey = (row: AttributionFact) => JSON.stringify([row.source,row.conversionAction,row.attributionWindow,row.dateBasis]);
const purchaseAction = (row: AttributionFact) => /purchase|completed( |_)?sale|køb/i.test(row.conversionAction??row.metric);
const spendDateBases: Record<string,readonly string[]> = {
  google_ads:["source_segments_date","interaction"],
  meta:["source_DateStart","impression"],
  microsoft_ads:["microsoft_ads_report_utc_day"],
  openai_ads:["ad_event_time"],
};

function campaignRoas(media: MediaFact[], ads: AttributionFact[], spend: Metric) {
  const first = ads[0];
  if (!first || spend.status !== "ok" || !media.length || !first.conversionAction
    || !spendDateBases[first.source]?.includes(first.dateBasis)
    || media.some(row=>partial(row) || row.currency!==spend.unit || row.funding!==media[0].funding)) return null;

  // Match exactly the campaign grain used by the spend aggregation, in the same source batches.
  const keyOf = (row: MediaFact | AttributionFact) => JSON.stringify([row.date,row.grain,row.snapshotId,row.sourceTimezone]);
  const selectedRows = new Set(selectCampaignDetailRows(media).rows);
  const selectedMedia = media.filter(row=>selectedRows.has(row));
  const spending = byKey(selectedMedia,keyOf);
  const attributed = byKey(ads,keyOf);
  const comparable = [...spending].flatMap(([key, rows])=>{
    const candidates = attributed.get(key)??[];
    if (rows.length===1 && rows[0].grain==="campaign" && candidates.length===1 && rows[0].snapshotId) return candidates;
    const ids = new Set(rows.map(row=>`${row.externalId}:attribution`));
    const matched = candidates.filter(row=>ids.has(row.externalId));
    return matched.length===rows.length ? matched : [];
  });
  const spendDates = new Set(selectedMedia.map(row=>row.date));
  // These adapters flag otherwise reportable observations when the source window is unspecified.
  const windowUnspecified = /^(ukendt|unknown|unified_ad_set_window)$/i.test(first.attributionWindow);
  const coversValue = (row: AttributionFact) => !partial(row) || windowUnspecified && row.quality==="partial" && row.coverage==="partial";
  if (comparable.length!==selectedMedia.length || ads.some(row=>!spendDates.has(row.date))
    || comparable.some(row=>!coversValue(row) || row.value==null || row.currency!==spend.unit)) return null;
  const definition={source:first.source,action:first.conversionAction,window:first.attributionWindow,dateBasis:first.dateBasis};
  const result=attributedMetrics(spend,comparable.map(row=>({
    ...definition,value:row.value,conversions:row.count,currency:row.currency!,coverage:"complete",
  })),definition);
  return result.roas.value;
}

function measurements(media: MediaFact[], attribution: AttributionFact[], web: WebCampaignFact[], scope: Scope, expectedDays: number) {
  const currency = scope.currency ?? "DKK";
  const funding = media.length && media.every(row=>row.funding==="grant") ? "grant_credit" as const : "cash" as const;
  const spendRows = media.filter(observed);
  const reportCurrency = funding === "grant_credit" && new Set(media.map(row=>row.currency)).size === 1 ? media[0].currency??currency : currency;
  const cost = mediaMetrics(spendRows.map(row=>({...row,clickDefinition:row.clickKind})),{currency:reportCurrency,funding});
  const collectedAttribution = [...byKey(attribution.filter(observed),attributionKey).values()];
  const purchase = collectedAttribution.filter(rows=>purchaseAction(rows[0]));
  const preferred = purchase.length ? purchase : collectedAttribution;
  const ads = preferred.length===1 ? preferred[0] : [];
  const summaryAds = [...byKey(ads,row=>row.date).values()].flatMap(rows=>{
    const campaign = rows.filter(row=>row.grain==="campaign");
    return campaign.length ? campaign : rows;
  });
  const webGroups = [...byKey(web.filter(observed),providerKey).values()];
  const webRows = webGroups.length===1 ? webGroups[0] : [];
  const coverage = media.length
    ? cost.coverage==="missing" ? "missing" : media.some(partial) || new Set(spendRows.map(row=>row.date)).size<expectedDays ? "partial" : cost.coverage
    : webRows.length ? webRows.some(partial) || new Set(webRows.map(row=>row.date)).size<expectedDays ? "partial" : "complete" : "missing";
  return {
    spend:value(cost.spend), clicks:value(cost.clicks), impressions:value(cost.impressions),
    conversions:aggregate(summaryAds,row=>row.count),
    conversionValue:aggregate(summaryAds.filter(row=>row.currency===reportCurrency),row=>row.value),
    attributedRoas:campaignRoas(media,ads,cost.spend),
    attributionDefinition: ads[0] ? {source:ads[0].source,action:ads[0].conversionAction??ads[0].metric,
      window:ads[0].attributionWindow,dateBasis:ads[0].dateBasis,isPurchase:purchaseAction(ads[0])} : null,
    attributionComparable: summaryAds.length>0 && summaryAds.every(row=>!partial(row) && row.count!=null),
    attributionDays: new Set(summaryAds.map(row=>row.date)).size,
    sessions:aggregate(webRows,row=>row.sessions), purchases:aggregate(webRows,row=>row.purchases),
    webRevenue:aggregate(webRows.filter(row=>row.currency===currency),row=>row.webRevenue),webCurrency:currency,
    webBasis:webRows[0] ? providerKey(webRows[0]) : null,
    webMissingReason:webGroups.length>1?"Flere GA4-grundlag matcher. Vælg ét entydigt grundlag.":null,
    currency:reportCurrency,coverage,
  };
}

async function campaignData(raw: unknown, mode: string) {
  const asOf=appAsOf(mode);
  const scope=scopeFor(raw,asOf);
  const today=localDay(asOf).toString();
  const recent={from:dateAdd(today,-7),to:dateAdd(today,-1)};
  const filters=filterSchema.parse(raw);
  const range={from:scope.from,to:scope.to};
  const [media,latest,attribution,web,settings]=await Promise.all([
    readMedia(range),readMedia(recent),readAttribution(range),readWebCampaigns(range),list("setting",{limit:5000}),
  ]);
  const records=await catalogue([...media,...latest]);
  const accounts=campaignAccounts(settings,workspaceCampaignAccounts);
  const byExternalId=byKey(records,row=>String(row.data.externalId??""));
  const byUtm=byKey(records.filter(row=>row.data.utmSource&&row.data.utmMedium&&row.data.utmCampaign),row=>utmKey(row.data));
  const mediaById=byKey(media.filter(row=>row.campaignId),row=>row.campaignId!);
  const latestById=byKey(latest.filter(row=>row.campaignId),row=>row.campaignId!);
  const attributionByKey=byKey(attribution.filter(row=>row.campaignId),mediaKey);
  const webByUtm=byKey(web,utmKey);
  const options = records.map(row=>{
    const data=row.data;
    const tracking=data.tracking==="utm"?"utm" as const:"ads" as const;
    const id=text(data.externalId);
    const possible=tracking==="utm"?[]:(mediaById.get(id??"")??[]).filter(fact=>hasMediaIdentity(data,fact)&&withinDates(data,fact.date));
    const possibleLatest=tracking==="utm"?[]:(latestById.get(id??"")??[]).filter(fact=>hasMediaIdentity(data,fact));
    const distinct=[...new Map([...possible,...possibleLatest].map(fact=>[mediaKey(fact),fact])).values()];
    const linked=distinct.length===1 ? distinct[0] : undefined;
    const adFacts=linked?(attributionByKey.get(mediaKey(linked))??[]).filter(fact=>withinDates(data,fact.date)):[];
    const matchingRecords=byExternalId.get(id??"")??[];
    const assigned=linked?possible.filter(fact=>preferredCampaign(fact,matchingRecords)===row.id):[];
    const scopedMedia=assigned.filter(fact=>(!scope.product || (fact.product??data.product)===scope.product) && (!scope.market || (fact.market??data.market)===scope.market));
    const hasDimension=(!scope.product || scopedMedia.length===possible.length) && (!scope.market || scopedMedia.length===possible.length);
    const utm=utmKey(data);
    const selectedWeb=(webByUtm.get(utm)??[]).filter(fact=>{
      const owners=(byUtm.get(utm)??[]).filter(item=>withinDates(item.data,fact.date));
      return owners.length===1 && owners[0].id===row.id && (!scope.product||(fact.product??data.product)===scope.product)
        && (!scope.market||(fact.market??data.market)===scope.market) && (!filters.region||(fact.region??data.region)===filters.region);
    });
    const accountId=text(data.accountId)??linked?.accountId;
    const channel=campaignChannel(data);
    const account=channel==="google"?accountFor(accountId,accounts):undefined;
    const rule=classification(data,row.id);
    const primary=rule?.origin==="rule" && !rule.confirmed ? null : rule?.primary??null;
    const start=text(data.validFrom??data.from);
    const end=text(data.validTo??data.to);
    const days=Math.max(0,Math.round((Date.parse(end&&end<scope.to?end:scope.to)-Date.parse(start&&start>scope.from?start:scope.from))/86400000)+1);
    return {...row,name:text(data.name)??"Kampagne",channel,channelLabel:channel==="other"?(text(data.otherChannel)??(data.channel!=="other"?text(data.channel):undefined)??"Andet"):channelLabels[channel],
      accountId:accountId??null,accountKey:account?.accountKey??null,accountLabel:account?.name??(channel==="google"?accountId??null:null),
      sourceLabel:articleSource(text(data.source)??linked?.source??(tracking==="utm"?"ga4":"manual")),
      ...latestStatus(data,today,possibleLatest),primary,tracking,following:data.following===true,
      funding: scopedMedia.length ? (scopedMedia.every(fact=>fact.funding==="grant")?"grant_credit" as const:"cash" as const) : null,
      metrics:measurements(scopedMedia,hasDimension?adFacts.filter(fact=>linked && preferredCampaign({...linked,date:fact.date},matchingRecords)===row.id):[],selectedWeb,scope,days),
      classification:rule,measurementConflict:distinct.length>1,
    };
  });
  const selectOptions = (rows: [string | null | undefined,string | null | undefined][]) =>
    [...new Map(rows.flatMap(([value,label])=>value?[[value,label??value] as const]:[]))].map(([value,label])=>({value,label})).sort((a,b)=>a.label.localeCompare(b.label,"da-DK"));
  const category=(dimension:string,value:string|undefined) => !value?undefined:text(settings.find(row=>row.data.kind==="category"&&row.data.dimension===dimension&&row.data.value===value)?.data.name);
  const facets={
    channels:selectOptions(options.map(item=>[item.channel,channelLabels[item.channel]])),
    accounts:selectOptions(options.filter(item=>item.channel==="google").map(item=>[item.accountKey??item.accountId,item.accountLabel])),
    products:selectOptions(options.map(item=>{const value=text(item.data.product);return [value,category("product",value)];})),
    markets:selectOptions(options.map(item=>{const value=text(item.data.market);return [value,category("market",value)];})),
    regions:selectOptions(options.map(item=>[text(item.data.region),text(item.data.region)])),
  };
  const items=options.filter(item=>{
    const query=lower(filters.q);
    const search=[item.name,item.channelLabel,item.accountLabel,item.data.externalId,item.data.utmCampaign,item.data.region].map(lower).filter(Boolean).join(" ");
    return (!query||search.includes(query))
      && (!scope.channel||[item.channel,item.channelLabel,item.data.channel].some(value=>lower(value)===lower(scope.channel)))
      && (!scope.product||item.data.product===scope.product)
      && (!scope.market||item.data.market===scope.market) && (!filters.region||item.data.region===filters.region)
      && (!filters.accountId||[item.accountId,item.accountKey].includes(filters.accountId))
      && (!filters.tracking||item.tracking===filters.tracking)
      && (!filters.stage||(item.primary??"unknown")===filters.stage)
      && (!filters.status||item.status===filters.status)
      && (!filters.following||item.following===(filters.following==="true"));
  }).sort((a,b)=>Number(b.status==="active")-Number(a.status==="active")||a.name.localeCompare(b.name,"da-DK"));
  return {items,filters:facets,scope,asOf,settings,tracking:filters.tracking};
}

const ideaKind = "campaign_idea";
type SavedIdeaData = { name: string; idea: CampaignIdea };
const ideaChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), ideaId: z.string().max(550), scope: fieldsSchema }),
  z.object({ action: z.literal("remove"), id: z.uuid(), version: z.number().int().positive() }),
]);

export async function campaignPortfolio(raw: unknown, mode: string) {
  const {items,filters,scope,asOf,tracking}=await campaignData(raw,mode);
  const [research, checks, pages, savedIdeas] = await Promise.all([
    keywordResearch({ from: scope.from, to: scope.to }, mode),
    list("seo_check", { filters: { status: "planned" }, sort: { field: "scheduledDate", direction: "asc" } }),
    list("seo_plan"),
    list<SavedIdeaData>(ideaKind),
  ]);
  const opportunities = generateCampaignIdeas({ campaigns: items, search: research.observed, checks, pages, tracking,
    scope: { ...scope, today: localDay(asOf).toString() }, demo: mode === "demo" });
  return {items,filters,scope,asOf,opportunities,savedIdeas: savedIdeas.filter(({ data }) => !tracking || data.idea.template.tracking === tracking)};
}

export async function changeCampaignIdea(body: unknown, mode: string, key?: string) {
  const change = ideaChange.parse(body);
  if (change.action === "remove") return archive(ideaKind, change.id, change.version, { key });

  const id = uuidFor(`saved-campaign-idea:${mode}:${change.ideaId}`);
  const existing = await get<SavedIdeaData>(ideaKind, id);
  if (existing && !existing.archivedAt) return existing;
  const { opportunities } = await campaignPortfolio(change.scope, mode);
  const idea = opportunities.find(({ id }) => id === change.ideaId);
  if (!idea) throw new AppError("not_found", "Idéen findes ikke længere for den valgte periode. Indlæs siden igen.", 404);
  try {
    return existing ? await restore(ideaKind, id, existing.version, undefined, { key })
      : await create<SavedIdeaData>(ideaKind, { name: idea.title, idea }, { id, key });
  } catch (error) {
    const current = await get<SavedIdeaData>(ideaKind, id);
    if (current && !current.archivedAt) return current;
    throw error;
  }
}

export async function campaignFunnel(raw: unknown, mode: string) {
  const { items,filters,scope,asOf,settings,tracking } = await campaignData(raw,mode);
  const roles: (FunnelRole|"unknown")[] = [...Object.keys(funnelRoles) as FunnelRole[],"unknown"];
  const stages = roles.map(role=>{
    const allocated=items.flatMap(item=>{
      const shares=allocateFunnel(item.metrics.spend??"0",item.primary?item.classification?.weights:null,item.primary).allocated;
      return shares.filter(share=>share.role===role&&Number(share.percent)>0).map(share=>({item,spend:share.spend}));
    });
    const primary=items.filter(item=>(item.primary??"unknown")===role);
    const attribution=new Set(primary.flatMap(item=>item.metrics.attributionDefinition?[JSON.stringify(item.metrics.attributionDefinition)]:[]));
    const webBasis=new Set(primary.flatMap(item=>item.metrics.webBasis?[item.metrics.webBasis]:[]));
    const uniqueUtm=[...new Map(primary.filter(item=>item.metrics.webBasis).map(item=>[`${item.metrics.webBasis}:${utmKey(item.data)}`,item])).values()];
    const cost=allocated.filter(({item})=>item.funding==="cash"&&item.metrics.spend!=null);
    const category=settings.find(row=>row.data.kind==="category"&&row.data.dimension==="funnel"&&row.data.value===role);
    return {role,name:text(category?.data.name)??(role==="unknown"?"Uden formål":funnelRoles[role].name),campaignIds:allocated.map(({item})=>item.id),
      spend:aggregate(cost,row=>row.spend),
      impressions:aggregate(primary,item=>item.metrics.impressions), clicks:aggregate(primary,item=>item.metrics.clicks),
      conversions:attribution.size===1?aggregate(primary,item=>item.metrics.conversions):null,
      conversionValue:attribution.size===1?aggregate(primary.filter(item=>item.metrics.currency===(scope.currency??"DKK")),item=>item.metrics.conversionValue):null,
      sessions:webBasis.size===1?aggregate(uniqueUtm,item=>item.metrics.sessions):null,
      purchases:webBasis.size===1?aggregate(uniqueUtm,item=>item.metrics.purchases):null,
      webRevenue:webBasis.size===1?aggregate(uniqueUtm,item=>item.metrics.webRevenue):null,
      coverage:cost.length?(cost.some(({item})=>item.metrics.coverage!=="complete")?"partial":"complete"):"missing",
    };
  });
  const opportunities = generateCampaignIdeas({ campaigns: items, search: [], checks: [], pages: [], tracking,
    scope: { ...scope, today: localDay(asOf).toString() }, demo: mode === "demo" });
  return {items,filters,scope,stages,opportunities};
}

export async function refreshCampaignReviews(mode: string, known?: Awaited<ReturnType<typeof campaignData>>) {
  const today=localDay(appAsOf(mode)).toString();
  const recent={from:dateAdd(today,-7),to:dateAdd(today,-1)};
  const {items}=known??await campaignData(recent,mode);
  const active=new Set<string>();
  for (const item of items) {
    if (item.status!=="active") continue;
    const m=item.metrics;
    const needsPurpose=m.spend!==null && Number(m.spend)>0 && (!item.primary || !item.data.product);
    const conversionIssue=item.primary==="conversion" && item.funding==="cash" && m.attributionDefinition?.isPurchase
      && m.attributionComparable && m.attributionDays>=5 && m.conversions!==null && Number(m.conversions)===0
      && m.spend!==null && Number(m.spend)>0;
    const urgent=Boolean(conversionIssue && m.currency==="DKK" && Number(m.spend)>=5000);
    const reason=conversionIssue?"no-purchases":needsPurpose?"missing-purpose":null;
    if (!reason) continue;
    const title=conversionIssue?`Gennemgå ${item.name}`:`Udfyld formål eller produkt for ${item.name}`;
    const description=conversionIssue
      ? "Annoncekilden har registreret forbrug og nul tilskrevne køb i det dækkede udsnit af de seneste syv afsluttede dage. Kontrollér købsmåling og landingsside."
      : "Kampagnen har registreret forbrug. Vælg formål og produkt, så du kan se den i det rigtige trin og filter.";
    const key=fingerprint(["campaign-review",reason,item.id]);
    const id=uuidFor(key);
    active.add(id);
    if(await get("action",id)) continue;
    try {
      await create("action",{
        title,description,status:"new",type:"Kampagne",origin:"rule",rule:"campaign_review",signalKey:key,
        priority:urgent?"high":"normal",severity:urgent?"critical":"attention",score:urgent?55:26,
        dueDate:urgent?today:null,objectId:item.id,objectRoute:"/campaigns",channel:item.channel,
        product:item.data.product,market:item.data.market,
        evidence:{source:item.sourceLabel,from:recent.from,to:recent.to,observedSpend:m.spend,currency:m.currency,
          conversions:m.conversions,definition:m.attributionDefinition,coverage:m.coverage},
      },{id,actor:"worker"});
    } catch (error) {
      if(!await get("action",id)) throw error;
    }
  }
  return active;
}
