// Shared constants. Referenced in .sqlx as ${constants.RAW_PROJECT}.
// Files in includes/ are injected as globals into every definition file,
// named after the file: constants.js -> `constants`.

const RAW_PROJECT = "ums-digital-core-automation";

// Source datasets, one per ingestion tool. Nothing in this repo writes
// to any of these.
const DATASETS = {
  kebooladv: "kebooladv",         // DV360 (Keboola). CM360 lived here
                                  // until 2026-10-12, when its tables
                                  // were dropped and recreated in
                                  // keboola_cm360 below.
  cm360:     "keboola_cm360",     // CM360 (Keboola), since 2026-10-12
  meta:      "facebook_ads_weld", // Meta (Weld)
  tiktok:    "tiktok_ads",        // TikTok (Weld)

  // TikTok, a SECOND time, through Keboola. Not a replacement: it
  // carries one table, device platform at AD level with the video
  // metrics Weld's breakdown reports do not have. Verified 2026-10-30
  // against tiktok_ads.campaign_platform_report -- identical on all
  // eight overlapping days, impressions to the unit and spend to the
  // seventh decimal. Same feed, two vendors, different column sets.
  tiktok_keboola: "keboola_tiktok",
  gads:      "google_ads",        // Google Ads (Weld)

  // Teads (Keboola). Arrived 2026-10-30. The first extract in this
  // project to carry a load timestamp (extracted_at), which is what
  // finally makes a correct de-duplication possible -- every other
  // Keboola source has to be de-duplicated on "largest wins" because
  // nothing says which read is the newest.
  teads:     "keboola_teads",

  // Taboola (Keboola). Arrived 2026-11-05. Two tiny tables and the
  // FIRST channel in this warehouse that bills in USD -- every other
  // one is EUR or converts from RON. That is why MonthlyExchangeRate
  // gained an ExchangeRateUSD column the same day.
  taboola:   "keboola_taboola",

  // Adform (Keboola). Arrived 2026-11-05. ONE table, one client
  // (HORNBACH RO), EUR. Carries unique_reach, which most channels do
  // not. Its delivery rows duplicate inside a recent window -- see
  // stg_adform_daily.
  adform:    "keboola_adform",

  // ChatGPT Ads (Keboola). Arrived 2026-11-06. Three tables, and the
  // first channel here with MIXED currencies inside one feed -- 12 RON
  // accounts and 4 EUR ones, stated per account by the source.
  chatgptads: "keboola_chatgptads",

  // LinkedIn (Weld). Arrived 2026-12-10. The FIRST channel modelled here
  // that the legacy MASTER_TABLE pipeline already covered, which is why
  // it is also the only one with an outside figure to reconcile against
  // -- see the note on fct_linkedin_campaign_daily.
  //
  // NOT keboola_linkedin. That dataset landed the same morning and is
  // empty: ten tables, no delivery rows, and a single account
  // (511096525, USD, BILLING_HOLD) that appears nowhere in two years of
  // LinkedIn history. The extractor was authorised against an account
  // that has never run media. Weld is the working feed.
  linkedin:  "weld_linkedin_ads",

  final:     "FINAL_TABLES",      // hand-built reference data that predates
                                  // this project. Home of MonthlyExchangeRate.
};

// Output datasets. Channel stacks keep the <channel>_<layer> pattern
// already deployed for cm360 and dv360.
//
// _seeds holds reference data. Two kinds live there and they behave
// differently — see definitions/seeds/README.md:
//   * code-defined seeds  -> type "table", rebuilt from this repo
//   * hand-maintained     -> type "operations", CREATE TABLE IF NOT
//                            EXISTS, never truncated by a run
const SCHEMAS = {
  dv360_staging:   "dv360_staging",
  dv360_seeds:     "dv360_seeds",
  dv360_marts:     "dv360_marts",
  dv360_reporting: "dv360_reporting",

  cm360_staging:   "cm360_staging",
  cm360_seeds:     "cm360_seeds",
  cm360_marts:     "cm360_marts",
  cm360_reporting: "cm360_reporting",

  meta_staging:    "meta_staging",
  meta_seeds:      "meta_seeds",
  meta_marts:      "meta_marts",
  meta_reporting:  "meta_reporting",

  tiktok_staging:   "tiktok_staging",
  tiktok_marts:     "tiktok_marts",
  tiktok_reporting: "tiktok_reporting",

  gads_staging:     "gads_staging",
  gads_marts:       "gads_marts",
  gads_reporting:   "gads_reporting",

  teads_staging:    "teads_staging",
  teads_marts:      "teads_marts",
  teads_reporting:  "teads_reporting",

  taboola_staging:   "taboola_staging",
  taboola_marts:     "taboola_marts",
  taboola_reporting: "taboola_reporting",

  adform_staging:    "adform_staging",
  adform_marts:      "adform_marts",
  adform_reporting:  "adform_reporting",

  chatgptads_staging:   "chatgptads_staging",
  chatgptads_marts:     "chatgptads_marts",
  chatgptads_reporting: "chatgptads_reporting",

  linkedin_staging:     "linkedin_staging",
  linkedin_marts:       "linkedin_marts",
  linkedin_reporting:   "linkedin_reporting",

  core_staging:    "core_staging",
  core:            "core",      // cross-channel, channel-agnostic schema
  core_seeds:      "core_seeds",
  reporting:       "reporting", // cross-channel Looker Studio surface
};

// Channel labels used in the core union. Never free-typed in a model.
const CHANNEL = {
  dv360: "DV360",
  cm360: "CM360",
  meta:  "Meta",
  tiktok: "TikTok",
  gads:   "Google Ads",
  teads:  "Teads",
  taboola: "Taboola",
  adform:  "Adform",
  chatgptads: "ChatGPT Ads",
  linkedin: "LinkedIn",
};

// Every partitioned fact in this project is PARTITION BY date. Some
// carry requirePartitionFilter, which means any query — including a
// downstream model — must filter on date or BigQuery refuses to run it.
//
// AND INCLUDING DATAFORM'S OWN ASSERTIONS. A table with
// requirePartitionFilter must NOT declare uniqueKey, nonNull or
// rowConditions in its config: Dataform generates those without a date
// filter and every one of them fails on every run. Three marts already
// hit this. Write the grain check by hand instead, with
// allPartitions() in it — see assert_meta_ad_daily_grain.
//
// Null keys are the other half of that rule, and they are checked
// against STAGING, never the mart: a NULL date lands in the __NULL__
// partition, which the partition filter excludes, so a mart with
// requirePartitionFilter cannot see its own null dates.
// This is the filter those models use: wide enough to be a no-op,
// narrow enough to satisfy BigQuery. Written once so it is never
// fat-fingered into something that actually drops rows.
//
//   WHERE ${constants.allPartitions()}        -- unaliased
//   WHERE ${constants.allPartitions("f")}     -- f.date
function allPartitions(alias) {
  const col = alias ? `${alias}.date` : "date";
  return `${col} > DATE '2000-01-01'`;
}

// Dataform auto-creates a dataset for a `table` or `view` action, but NOT
// for an `operations` action — it just runs your SQL, and CREATE TABLE
// against a missing dataset fails instantly. The hand-maintained seeds are
// all operations, and core_seeds has nothing else in it, so its dataset
// would never exist.
//
// self() gives `project.dataset.table` already backtick-quoted. This trims
// it to `project.dataset` so an operation can create its own dataset first.
// Done here rather than inline because a .sqlx body is a JS template
// literal and a raw backtick in one would terminate it.
//
//   CREATE SCHEMA IF NOT EXISTS ${constants.schemaOf(self())}
function schemaOf(selfTarget) {
  const parts = selfTarget.split(".");
  return `${parts[0]}.${parts[1]}\``;
}

// Weld rewrites a rolling window of past days rather than only appending
// yesterday, because Google keeps attributing conversions for weeks after
// the click. Measured on google_ads.campaign_stats, 2026-09-23: every day
// from 23 August to 23 September was re-synced that morning, and each
// earlier day was last touched exactly 31 days after it happened. So the
// window is 31 days; 35 is that plus a margin.
//
// Nothing uses this yet — every mart is a full rebuild. It is defined now
// because the moment an incremental model appears (ad, keyword or search
// term level, where the volume will force it) this is the number it must
// reload, and getting it wrong means late conversions never arrive.
const WELD_LOOKBACK_DAYS = 35;

module.exports = {
  RAW_PROJECT, DATASETS, SCHEMAS, CHANNEL, allPartitions, schemaOf,
  WELD_LOOKBACK_DAYS,
};
