export const overviewMetricKeys = [
  "spend", "revenue", "orders", "observedRevenue", "observedTransactions", "impressions", "clicks", "cpm", "cpc", "ctr",
  "roas", "attributedValue", "shopRevenue", "shopPurchases", "storeVisits", "averagePurchaseValue",
] as const;

export type OverviewMetricKey = typeof overviewMetricKeys[number];
