-- ---------------------------------------------------------------------
-- LinkedIn warehouse vs FINAL_TABLES.MASTER_TABLE
--
-- Set the period below, run it, read the three results. Nothing here
-- writes anything.
--
-- WHY THIS EXISTS: LinkedIn is the ONE channel this project models that
-- the legacy MASTER_TABLE pipeline already covered, so it is the only
-- one with an independent figure to check against. The two will never
-- agree exactly and should not be expected to -- what matters is that
-- the money agrees and that every difference has a named cause.
--
-- Verified 2026-12-11, November 2026, on the 48 campaigns both sides
-- carry:
--
--                   warehouse     MASTER_TABLE      diff
--   cost            15,819.47        15,820.16     -0.004%
--   video views        112,562          112,581     -0.02%
--   clicks              12,254           12,121     +1.10%
--   impressions      1,408,122        1,387,971     +1.45%
--   engagements         19,573           19,147     +2.2%
--
-- THE DELIVERY COUNTS RUNNING HIGHER HERE IS CORRECT, not a bug. Weld
-- re-syncs a rolling window and picks up LinkedIn's restatements; the
-- legacy pipeline wrote each day once and never read it again.
--
-- TWO THINGS WILL ALWAYS SHOW UP IN STEP 2 AND ARE NOT ERRORS:
--
--   * 509590153 (RO - BMW), 506699955 (Akcenta Romania) and 509592158
--     (RO - MINI) are in MASTER_TABLE and NOT in Weld. All three stopped
--     delivering by 2026-07-30, before the feed was built. For anything
--     earlier than 2026-08 on those three, MASTER_TABLE is the only
--     source.
--   * 529450129 (CloudXEdge), 526570823 (BCR Asigurari de Viata) and
--     557998072 (SSN) are in Weld and NOT in MASTER_TABLE. June to
--     October that is 5,209.08 + 894.89 + 350.00 the legacy pipeline
--     never saw.
--
-- AND ONE THING THAT IS AN ERROR, IN MASTER_TABLE: it stamps every
-- LinkedIn row 'EUR'. 13 of the 78 accounts bill in USD. Account
-- 514451305, ProCredit Bank Romania, carries 3,615.78 "EUR" against
-- 3,615.29 USD here, over 2026-02-01 to 03-30. Step 3 lists every
-- account where that applies. Do not "fix" the warehouse to match.
-- ---------------------------------------------------------------------

DECLARE de_la   DATE DEFAULT DATE '2026-11-01';
DECLARE pana_la DATE DEFAULT DATE '2026-11-30';

-- ---------------------------------------------------------------------
-- PASUL 1: totalul. Costul e ce conteaza; restul se misca cu cateva
-- procente pentru ca Weld reciteste zilele trecute si pipeline-ul vechi
-- nu le recitea.
-- ---------------------------------------------------------------------
WITH w AS (
  SELECT campaign_id,
         SUM(impressions)         AS impressions,
         SUM(clicks)              AS clicks,
         SUM(landing_page_clicks) AS landing_page_clicks,
         SUM(cost)                AS cost,
         SUM(video_views)         AS video_views,
         SUM(engagements)         AS engagements
  FROM `ums-digital-core-automation.linkedin_marts.fct_linkedin_campaign_daily`
  WHERE date BETWEEN de_la AND pana_la
  GROUP BY 1
),
m AS (
  SELECT Campaign_ID AS campaign_id,
         SUM(Impressions) AS impressions,
         SUM(Clicks)      AS clicks,
         SUM(Cost)        AS cost,
         SUM(Video_Views) AS video_views,
         SUM(Engagements) AS engagements
  FROM `ums-digital-core-automation.FINAL_TABLES.MASTER_TABLE`
  WHERE Platform = 'LinkedIn Ads' AND Date BETWEEN de_la AND pana_la
  GROUP BY 1
)
SELECT
  CASE WHEN m.campaign_id IS NULL THEN 'doar warehouse'
       WHEN w.campaign_id IS NULL THEN 'doar master'
       ELSE 'ambele' END                      AS unde,
  COUNT(*)                                    AS campanii,
  ROUND(SUM(IFNULL(w.cost, 0)), 2)            AS wh_cost,
  ROUND(SUM(IFNULL(m.cost, 0)), 2)            AS mt_cost,
  ROUND(SUM(IFNULL(w.cost, 0)) - SUM(IFNULL(m.cost, 0)), 2) AS dif_cost,
  SUM(IFNULL(w.impressions, 0))               AS wh_impr,
  SUM(IFNULL(m.impressions, 0))               AS mt_impr,
  SUM(IFNULL(w.clicks, 0))                    AS wh_clicks,
  SUM(IFNULL(m.clicks, 0))                    AS mt_clicks,
  SUM(IFNULL(w.landing_page_clicks, 0))       AS wh_landing_page_clicks,
  SUM(IFNULL(w.video_views, 0))               AS wh_video_views,
  SUM(IFNULL(m.video_views, 0))               AS mt_video_views,
  SUM(IFNULL(w.engagements, 0))               AS wh_eng,
  SUM(IFNULL(m.engagements, 0))               AS mt_eng
FROM w FULL OUTER JOIN m USING (campaign_id)
GROUP BY 1
ORDER BY 1;

-- ---------------------------------------------------------------------
-- PASUL 2: pe cont, numai acolo unde difera cu peste 1 unitate de
-- moneda. Fiecare rand trebuie sa aiba o explicatie din antetul de mai
-- sus; daca apare un cont nou aici, aia e o intrebare reala.
-- ---------------------------------------------------------------------
WITH w AS (
  SELECT account_id,
         ANY_VALUE(account_name) AS nume,
         ANY_VALUE(currency)     AS moneda,
         SUM(cost)               AS cost
  FROM `ums-digital-core-automation.linkedin_marts.fct_linkedin_campaign_daily`
  WHERE date BETWEEN de_la AND pana_la
  GROUP BY 1
),
m AS (
  SELECT Customer_ID AS account_id,
         ANY_VALUE(Customer_Name) AS nume,
         SUM(Cost) AS cost
  FROM `ums-digital-core-automation.FINAL_TABLES.MASTER_TABLE`
  WHERE Platform = 'LinkedIn Ads' AND Date BETWEEN de_la AND pana_la
  GROUP BY 1
)
SELECT
  COALESCE(w.account_id, m.account_id)        AS account_id,
  COALESCE(w.nume, m.nume)                    AS cont,
  w.moneda                                    AS moneda_reala,
  ROUND(IFNULL(w.cost, 0), 2)                 AS wh_cost,
  ROUND(IFNULL(m.cost, 0), 2)                 AS mt_cost,
  ROUND(IFNULL(w.cost, 0) - IFNULL(m.cost, 0), 2) AS dif
FROM w FULL OUTER JOIN m USING (account_id)
WHERE ABS(IFNULL(w.cost, 0) - IFNULL(m.cost, 0)) > 1
ORDER BY ABS(IFNULL(w.cost, 0) - IFNULL(m.cost, 0)) DESC;

-- ---------------------------------------------------------------------
-- PASUL 3: conturile in care MASTER_TABLE scrie EUR si contul nu e in
-- EUR. Suma din mt_cost nu e in euro, desi asa scrie langa ea.
-- ---------------------------------------------------------------------
SELECT
  a.account_id,
  a.account_name    AS cont,
  a.currency_code   AS moneda_reala,
  ANY_VALUE(m.Currency) AS moneda_in_master,
  ROUND(SUM(m.Cost), 2) AS suma_etichetata_gresit,
  MIN(m.Date) AS de_la, MAX(m.Date) AS pana_la
FROM `ums-digital-core-automation.FINAL_TABLES.MASTER_TABLE` m
JOIN `ums-digital-core-automation.linkedin_marts.dim_linkedin_account` a
  ON a.account_id = m.Customer_ID
WHERE m.Platform = 'LinkedIn Ads'
  AND a.currency_code != m.Currency
GROUP BY 1, 2, 3
ORDER BY suma_etichetata_gresit DESC;
