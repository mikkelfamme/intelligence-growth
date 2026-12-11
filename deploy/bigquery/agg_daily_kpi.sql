-- Forudberegnet dagstabel til forsiden "I dag" (HISTORY_SOURCE=bigquery).
--
-- Hvorfor: martets views samler rå tabeller ved hver forespørgsel. En forespørgsel på fem dages
-- nøgletal direkte mod views kan scanne over en gigabyte. Denne tabel har én række pr. dag,
-- så appen læser kilobytes og svarer på millisekunder.
--
-- Kørsel: som planlagt forespørgsel i BigQuery (Scheduled Query) hver morgen og igen sidst på
-- formiddagen, efter at kildernes egne indlæsninger er færdige. MERGE genberegner de seneste
-- 40 dage, så sene korrektioner fra GA4 og annonceplatformene kommer med.
--
-- Erstat pladsholderne, før forespørgslen gemmes (de må ikke committes med rigtige værdier):
--   ${PROJECT}                      Google Cloud-projektet med martet
--   ${DATASET}                      martets datasæt
--   ${EXCLUDED_GOOGLE_ADS_ACCOUNTS} Google Ads-konti, der ikke er betalt medie (fx Grants),
--                                   som kommasepareret liste af tekster: '1111111111','2222222222'
--
-- Tabellen oprettes første gang med:
--   CREATE TABLE IF NOT EXISTS `${PROJECT}.${DATASET}.agg_daily_kpi` (
--     date DATE NOT NULL, spend_dkk NUMERIC, clicks INT64, impressions INT64,
--     revenue_dkk NUMERIC, orders INT64, revenue_source STRING,
--     google_ads_spend_dkk NUMERIC, meta_spend_dkk NUMERIC, refreshed_at TIMESTAMP NOT NULL
--   ) PARTITION BY DATE_TRUNC(date, MONTH) CLUSTER BY date;

DECLARE window_start DATE DEFAULT DATE_SUB(CURRENT_DATE('Europe/Copenhagen'), INTERVAL 40 DAY);
DECLARE window_end DATE DEFAULT DATE_SUB(CURRENT_DATE('Europe/Copenhagen'), INTERVAL 1 DAY);

MERGE `${PROJECT}.${DATASET}.agg_daily_kpi` AS target
USING (
  WITH days AS (
    SELECT date FROM UNNEST(GENERATE_DATE_ARRAY(window_start, window_end)) AS date
  ),
  google AS (
    SELECT date, SUM(spend_dkk) AS spend, SUM(clicks) AS clicks, SUM(impressions) AS impressions
    FROM `${PROJECT}.${DATASET}.google_ads_daily`
    WHERE date BETWEEN window_start AND window_end
      AND CAST(customer_id AS STRING) NOT IN (${EXCLUDED_GOOGLE_ADS_ACCOUNTS})
    GROUP BY date
  ),
  meta AS (
    SELECT date, SUM(spend_dkk) AS spend, SUM(clicks) AS clicks, SUM(impressions) AS impressions
    FROM `${PROJECT}.${DATASET}.meta_campaign_daily`
    WHERE date BETWEEN window_start AND window_end
    GROUP BY date
  ),
  web AS (
    SELECT date, SUM(purchase_revenue) AS revenue, SUM(transactions) AS orders
    FROM `${PROJECT}.${DATASET}.ga4_daily`
    WHERE date BETWEEN window_start AND window_end
    GROUP BY date
  )
  SELECT
    days.date,
    -- NULL, når ingen kilde har data for dagen. Så viser appen "mangler" i stedet for 0.
    CAST(IF(google.date IS NULL AND meta.date IS NULL, NULL, IFNULL(google.spend, 0) + IFNULL(meta.spend, 0)) AS NUMERIC) AS spend_dkk,
    IF(google.date IS NULL AND meta.date IS NULL, NULL, IFNULL(google.clicks, 0) + IFNULL(meta.clicks, 0)) AS clicks,
    IF(google.date IS NULL AND meta.date IS NULL, NULL, IFNULL(google.impressions, 0) + IFNULL(meta.impressions, 0)) AS impressions,
    CAST(web.revenue AS NUMERIC) AS revenue_dkk,
    CAST(web.orders AS INT64) AS orders,
    IF(web.date IS NULL, NULL, 'ga4') AS revenue_source,
    CAST(google.spend AS NUMERIC) AS google_ads_spend_dkk,
    CAST(meta.spend AS NUMERIC) AS meta_spend_dkk,
    CURRENT_TIMESTAMP() AS refreshed_at
  FROM days
  LEFT JOIN google USING (date)
  LEFT JOIN meta USING (date)
  LEFT JOIN web USING (date)
) AS source
ON target.date = source.date
WHEN MATCHED THEN UPDATE SET
  spend_dkk = source.spend_dkk, clicks = source.clicks, impressions = source.impressions,
  revenue_dkk = source.revenue_dkk, orders = source.orders, revenue_source = source.revenue_source,
  google_ads_spend_dkk = source.google_ads_spend_dkk, meta_spend_dkk = source.meta_spend_dkk,
  refreshed_at = source.refreshed_at
WHEN NOT MATCHED THEN INSERT ROW;
