# ums-media-warehouse

Dataform project for the UMS advertising warehouse in `ums-digital-core-automation`.
One repo for every paid channel: DV360, CM360, Meta, TikTok, Google Ads,
Teads, Taboola, Adform, ChatGPT Ads and LinkedIn are modelled here today.

Everything in `definitions/` supersedes the hand-run scripts in `all_scripts/`.
Those are kept as the record of what was deployed before; nothing reads them.

**Looking for which table to query?** That is [CATALOG.md](CATALOG.md) — every
table and view, what it is for, and what will catch you out. This file is about
how the project is built and maintained.

---

## Layers

Data flows in one direction and never skips a layer.

| Layer | Folder | Datasets | Type | What lives there |
|---|---|---|---|---|
| Sources | `definitions/sources/` | `kebooladv`, `facebook_ads_weld` | declarations | Declarations only. Nothing here is ever written to. |
| Staging | `definitions/staging/<channel>/` | `<channel>_staging` | views | Date parsing, type fixes, de-duplication, renames. No joins, no aggregation, no business logic. |
| Seeds | `definitions/seeds/<channel>/` | `<channel>_seeds`, `core_seeds` | tables + operations | Reference data. The only place a human decides anything. |
| Marts | `definitions/marts/<channel>/` | `<channel>_marts` | partitioned, clustered tables | One table per grain. Additive metrics only — a ratio is never stored. |
| Core | `definitions/core/` | `core` | table | Cross-channel union at campaign grain. |
| Reporting | `definitions/reporting/<channel>/` | `<channel>_reporting`, `reporting` | views | What Looker Studio connects to. Calculated metrics live here. |
| Assertions | `definitions/assertions/` | `dataform_assertions` | assertions | Checks that should turn the workflow red. |

`includes/metrics.js` holds every calculated metric — CPM, CTR, CPA, the rate
metrics. A reporting view never writes `SAFE_DIVIDE` by hand. Change a
definition once and every channel, every dashboard, follows.

`defaultLocation: EU` in `workflow_settings.yaml` is not optional. Every dataset
involved is EU and BigQuery cannot join across locations.

### Why ratios are never stored

A stored CTR is only correct at the grain it was stored at. Sum a column of
stored CTRs in Looker Studio and you get nonsense; average them and you get a
different kind of nonsense. Marts store numerators and denominators, reporting
views divide. That is the whole reason the reporting layer exists.

---

## Naming and `ref()`

**Every action name is globally unique, except where two channels deliberately
expose the same reporting surface.** `dv360_reporting.v_daily` and
`cm360_reporting.v_daily` share a name on purpose — a channel's main Looker
source is always called `v_daily`. Nothing refs a reporting view, so the
ambiguity never has to be resolved. If you ever need to `ref()` one, use the
object form.

Prefixes: `stg_`, `seed_`, `dim_`, `fct_`, `v_`. No version suffixes in names —
git handles versions, which is why `_v5` did not survive the port.

### Source refs are always qualified

Keboola named its raw extracts `fct_dv360_creative_daily`, `fct_dv360_geo_daily`
and so on — the same names our marts use. A bare `ref("fct_dv360_geo_daily")`
is therefore ambiguous between the raw extract in `kebooladv` and the mart in
`dv360_marts`, and Dataform resolves it to whichever it feels like. That is a
silent, self-referential loop, not an error you would notice in a dashboard.

So: **every reference to a source table names its dataset.**

```sqlx
FROM ${ref({ schema: constants.DATASETS.kebooladv, name: "fct_dv360_geo_daily" })}
```

This holds for all sources, not only the colliding ones, so nobody has to
remember which six are dangerous.

**And the same applies in the other direction.** Because those six names are
shared, a bare `ref("fct_dv360_geo_daily")` aimed at the *mart* is just as
ambiguous. Every reference to one of the six — from a reporting view, from an
assertion, from anywhere — names its schema too:

```sqlx
FROM ${ref({ schema: constants.SCHEMAS.dv360_marts, name: "fct_dv360_geo_daily" })}
```

Dataform fails compilation on this rather than guessing, so you find out
immediately. The six names are: `fct_dv360_creative_daily`,
`fct_dv360_geo_daily`, `fct_dv360_inventory_daily`,
`fct_dv360_placement_daily`, `fct_dv360_reach_daily`,
`fct_dv360_timeofday_daily`.

---

## Seeds: two kinds, and they behave differently

Both live in a `_seeds` dataset, and the difference matters.

**Code-defined** (`type: "table"`) — the rows live in this repo and the table is
rebuilt from them on every run. Editing the table in BigQuery achieves nothing;
edit the file.

- `dv360_seeds.seed_metric_catalog`, `seed_dimension_coverage`
- `cm360_seeds.seed_metric`
- `meta_seeds.seed_action_type`, `seed_result_type`

**Hand-maintained** (`type: "operations"` + `CREATE TABLE IF NOT EXISTS`) — the
rows were typed in by a human and a pipeline run must never destroy them.
Dataform creates the table if it is missing and then leaves it alone. Load them
with `INSERT` in the BigQuery console.

- `dv360_seeds.seed_line_item_flight` — booked flight dates
- `cm360_seeds.seed_site` — site names, which exist in no source table
- `core_seeds.seed_client_name_map` — canonical client names across channels

`hasOutput: true` is what makes an operation `ref()`-able. A hand-maintained
seed is empty on day one; every model that reads one falls back gracefully and
reports the gap in `reporting.v_data_gaps`.

### The one piece of JavaScript that earns its place

`includes/meta_actions.js` holds Meta's action-type mapping as a plain array.
Two things need that list and must never disagree: the seed table, and the
`PIVOT ... FOR metric_name IN (...)` column list in `meta_reporting.v_ad_daily`,
which SQL cannot read out of a table. The deployed Weld script solved this with
`DECLARE` + `EXECUTE IMMEDIATE`; Dataform compiles to static SQL, so the list is
generated at compile time instead and the dynamic SQL is gone.

Adding a Meta metric is one row in that array. The seed, the pivot and every
`n_*` / `val_*` column move together.

---

## Running it

Every model carries a channel tag and a layer tag, so any slice is one command.

```
dataform run --tags dv360        # rebuild one channel end to end
dataform run --tags staging      # every channel's staging layer
dataform run --tags seeds        # reference data only
dataform run --tags monitoring   # assertions without rebuilding anything
```

Tags in use: `dv360`, `cm360`, `meta`, `tiktok`, `gads`, `core` · `staging`,
`seeds`, `marts`, `reporting` · `monitoring`, `freshness`, `docs`.

Dependency order is derived from `ref()`, so a full run needs no orchestration
beyond `dataform run`.

### Assertions vs. data gaps — the distinction that keeps the pipeline honest

An **assertion** turns the workflow red. It is reserved for things that mean a
number is wrong:

| Assertion | Fires when |
|---|---|
| `assert_source_freshness` | any FEED stopped delivering. ONE threshold, 2 days, for every channel. **Every source is expected to carry today's date.** DV360 and CM360 land ~2 days back and are therefore red — that is a Keboola problem to fix, not a lag to tolerate — one row per mart, not per channel, because a connector can drop one table while the backbone keeps flowing |
| `assert_dv360_creative_coverage` | creative spend drops below the known ~85% |
| `assert_meta_spend_reconciliation` | de-duplication changed the money |
| `assert_meta_alias_leak` | a purchase alias got past the whitelist |
| `assert_meta_results_coverage` | spend exists under an optimization goal with no Results definition |
| `assert_meta_ad_daily_grain` | duplicate or null-keyed rows at Meta's base grain |
| `assert_meta_age_gender_grain` | the `age_gender` source stopped publishing 7-day windows, so the Monday filter is now wrong |
| `assert_gads_video_grain` | staging's de-duplication of `youtube_ads` stopped holding — rows would reach the mart twice and spend would double |
| `assert_staging_date_parsing` | a channel's date or hour string stopped parsing |
| `assert_tiktok_ad_coverage` | TikTok ad-level spend drops below the known ~98.6% of campaign-level |
| `assert_tiktok_grain` | TikTok started delivering duplicate rows, so staging now needs de-duplication |
| `assert_gads_grain` | Google Ads entity or stats grain stopped holding |
| `assert_gads_device_reconciliation` | the device split stopped summing to the campaign total |
| `assert_gads_ad_group_coverage` | a non-PMax campaign's ad groups stopped accounting for its spend |

Thresholds live in `workflow_settings.yaml`, not in the SQL.

**One check was demoted from an assertion to a data gap**, and the reason is
worth keeping. Comparing a Google Ads account's total against the sum of its
campaigns went through four thresholds — absolute, relative, excluding today,
then per account rather than per day — and every version was red on data that
turned out to be correct. Google restates cost for weeks, Weld re-syncs a
rolling 31-day window, and the two source tables are synced minutes apart, so
they will always disagree slightly. No threshold separated that from a real gap.
It now reports in `reporting.v_data_gaps` as `gads_account_spend_above_campaigns`,
where it is visible without turning the workflow red. If a check cannot be made
to go green on good data, it is the wrong check.

It claimed two more on 2026-10-16. `assert_cm360_hourly_grain` and
`assert_cm360_campaign_reconciliation` both went red on real upstream damage:
the CM360 extraction began duplicating rows, splitting hours and disagreeing
with itself on 2026-10-06. Over 07-11 October `cm360_hourly` reports 19,780,323
impressions against `cm360_united`'s 21,237,014 — a 6.9% gap, where over
01-05 October the same two reports agreed to **144 impressions in 21.4
million**. Nothing in this repo makes either green. Both now report as
`cm360_hourly_split_rows` and `cm360_unreliable_since_2026_10_06`, the second
of which says plainly that CM360 numbers from that date should not be trusted.

It claimed a third on 2026-10-14. `youtube_ads` started duplicating rows —
its sync inserts rather than replaces — and `assert_gads_video_grain` was
pointed at the raw table so the defect stayed visible. That made it
permanently red over something that **cannot affect any reported number**,
because staging de-duplicates and the mart is clean. It now watches the
de-duplication instead, and the source defect reports as
`gads_youtube_ads_duplicate_rows` in `v_data_gaps`.

**The test is not "is this real?" but "can a red light here be acted on by
whoever sees it?"** An upstream defect nobody in this repo can fix, with no
downstream effect, belongs in the work list — not in the gate.

The same rule claimed a second check on 2026-10-05. `assert_gads_video_grain`
originally compared `youtube_ads` spend against `campaign_stats` with a one-cent
tolerance and failed on its first run: 35 disagreeing campaign-days out of
28,015 (0.125%), worst 1.06, total 7.59. Two Google-sourced tables synced
minutes apart, against a platform that restates cost for weeks, will always
disagree slightly. The spend half moved to `v_data_gaps` as
`gads_youtube_ads_spend_drift` and the assertion kept only the grain check.
**Any check that compares two restating pulls of the same money belongs in
`v_data_gaps`, not in an assertion.**

## Incremental marts: DV360 and CM360

Every Meta, TikTok and Google Ads mart is a full rebuild, because Weld keeps
history. **Every DV360 and CM360 mart is incremental, because Keboola does not.**

Confirmed 2026-10-05: `kebooladv.fct_dv360_lineitem_daily_v5` held exactly
**one date**, and `kebooladv.cm360_hourly` likewise. The extracts are fully
replaced on each run. A full-rebuild mart over a one-day source writes a
one-day mart — which is what had already happened: `fct_dv360_daily` and
`fct_cm360_placement_daily` were down to a single day each.

Two strategies, because facts and dimensions need different things:

**The Keboola window is 14 days as of 2026-10-13** — DV360 and CM360 now match.
CM360 started at 7 and was widened. Neither has anything before **2026-09-28**;
that history is gone and only a Keboola backfill brings it back.

**Facts append.** `type: "incremental"` with no `uniqueKey`, loading any date
not already present:

```
${when(incremental(),
  `AND date NOT IN (SELECT DISTINCT date FROM ${self()}
                    WHERE ${constants.allPartitions()})`)}
```

Not `date > MAX(date)`: if Keboola ever backfills June–September, every
backfilled date is *older* than what is already loaded, and a MAX(date)
predicate would skip the lot. And not a `uniqueKey` MERGE either — half the
grain columns are nullable (`country`, `app_url`, `creative_asset`), BigQuery
MERGE joins with `=`, and `NULL = NULL` is never true, so a null-keyed row
would be re-inserted on every run forever. Loading each date exactly once
cannot duplicate anything.

**Dimensions merge.** `type: "incremental"` with `uniqueKey` on the entity id,
which is non-null, so the MERGE is sound. Each run sees only the entities in
today's one-day extract, refreshes those, and leaves the rest untouched.
Their activity columns (`first_active_date`, `lifetime_spend`) read from the
**incremental fact**, never from staging — staging is one day wide, so
anything derived from it alone would reset every night.

`fct_cm360_placement_daily` stays a plain `table`: it reads
`fct_cm360_placement_hourly`, so it inherits that table's history for free.

**AND IT HAS TO BE DONE IN EVERY ENVIRONMENT.** On 2026-10-16 production
failed on three CM360 views — `v_daily`, `v_geo_daily`, `v_floodlight_daily`
— while dev passed. The dev workspace had been full-refreshed on the 13th and
production never had, so production's dimensions still lacked `placement_name`,
`ad_name`, `creative_name` and `floodlight_config_id`, and the views selecting
them failed with `Unrecognized name`. `v_hourly` joins the same dimension and
did NOT fail, because it never selects those columns — that was the tell.

**ADDING A COLUMN TO AN INCREMENTAL MODEL NEEDS A FULL REFRESH.** An
incremental run MERGEs or INSERTs into a table that already exists, and a
column the target does not have is silently dropped. The run goes green, no
error anywhere, and the column simply is not there. That caught
`placement_name` on `dim_cm360_placement` on 2026-10-12.

There is no config flag for this. `onSchemaChange` is a dbt feature, not a
Dataform one — adding it to the 15 incremental models produced 15 compilation
errors and took the whole project down until it was removed. Do not try again.

The procedure is: add the column, then run that table **once** with full
refresh, then untick it. A full refresh on a DV360 or CM360 mart is cheap
because the Keboola source only holds one day anyway — but it is exactly what
must never be left on in a schedule.

So incremental models fail two ways, and they are opposites:

| change | symptom |
|---|---|
| a column changes TYPE | **loud** — the run fails on insert |
| a column is ADDED | **silent** — green run, column missing |

**THE TRADE-OFF: a date already loaded is never reloaded.** An upstream
restatement of an existing day is ignored, and DV360 revises conversions for
several days after delivery. When a restatement or a backfill matters, run the
table once with **full refresh** and it rebuilds from whatever the source holds.
That is also the recovery path if Keboola ever restores the lost history.

**Four** tables carry `requirePartitionFilter` and therefore have **no**
`assertions` block in their config: `fct_meta_ad_daily`,
`fct_meta_ad_action_daily`, `fct_meta_breakdown_daily` and
`fct_cm360_placement_hourly`. **Anything querying one of them needs a date
filter**, including assertions and views — `assert_source_freshness` went red
on 2026-10-12 for exactly that reason after gaining new branches.
Dataform generates those assertions without a date filter, and BigQuery refuses
to run an unfiltered query against such a table. The equivalent checks are
written by hand in `assert_meta_ad_daily_grain` and `assert_cm360_hourly_grain`,
where the filter can go in. If you add `requirePartitionFilter` to another
table, move its assertions out the same way.

**`reporting.v_data_gaps`** is everything else: unmapped sites, unnamed
advertisers, unmapped clients, action types with no seed row, breakdown rows
Weld could not attribute to an ad. These are work items, sized by rows and by
spend so they can be prioritised. They are deliberately *not* assertions — a
seed is empty on day one and a pipeline that is red from the start teaches
everyone to ignore red.

---

## Setup

1. Create the GitHub repo `ums-media-warehouse` and push this tree.
2. GCP Console → Dataform → Create repository, name `ums-media-warehouse`,
   region `europe-west1`.
3. Link it to the GitHub remote (Settings → Connect to a third-party
   repository; the PAT goes in Secret Manager).
4. Create a workspace named `dev-george`, pull from the remote.
5. Grant the Dataform service account BigQuery Data Editor on the target
   datasets, and Data Viewer on `kebooladv` and `facebook_ads_weld`.
6. Compile, read the generated SQL, then run tag by tag: `seeds`, then
   `staging`, then `dv360`, then the rest.
7. Populate the three hand-maintained seeds. Until you do,
   `reporting.v_data_gaps` is your to-do list.

---

## Known data limitations

These are properties of the source data, not bugs in this repo. Each one is
either asserted on or surfaced in `v_data_gaps`.

**DV360**

- Stopped delivering on 2026-08-25. `assert_source_freshness` catches a repeat
  within a day, and as of 2026-09-16 it is still red for this and for CM360.
  Leave it red: the fix is upstream in Keboola, and raising the threshold to
  get a green tick would hide the single most important fact about the data.
- `v_creative_daily` covers ~85% of spend. DV360 omits impressions it cannot
  attribute to a named creative. Use the creative stack to compare creatives,
  never to total money.
- `fct_dv360_inventory_daily` is backed by ONE day of source data. Media Type,
  Device, Environment, Exchange, Inventory Source, Channel and Ad Position exist
  nowhere else, so the table stays in place.
- The geo report has Country only, ~61 rows/month. Directional at best.
- `fct_dv360_floodlight_daily` is empty. `stg_dv360_floodlight` exists with no
  mart and no view behind it on purpose: an empty table on a dashboard reads as
  "zero conversions", not "no data".
- `fct_dv360_youtube_daily` is deliberately not staged. It would be a second
  source of truth for TrueView views.
- Spend is sell-side, advertiser currency. Different from the buy-side numbers
  in `DV360_Actuals`. Never present them as the same metric.

**CM360**

- No source table carries a site *name*. `seed_site` is the only thing standing
  between the dashboards and a wall of numeric IDs.
- `cm360_reach` is the only table with `advertiserId` and the advertiser name on
  the same row. `stg_cm360_advertiser_bridge` depends on that and is fragile by
  design — an advertiser absent from the reach report has no name anywhere.
- `viewable_rate` is **not** CM360's "Active View: % Viewable Impressions". The
  real metric divides by Measurable Impressions, which the Keboola report does
  not deliver, so ours reads lower than the CM360 UI. Add
  `activeViewMeasurableImpressions` to the report to close it.
- Placement Start/End Date are not in the report. `dim_cm360_placement` exposes
  first/last *active* date, derived from delivery. Do not use them for pacing.
- No currency column anywhere. `core` carries `currency = NULL` for CM360.
- **Stopped delivering on 2026-08-31.** Same as DV360, sixteen days later.
- **`media_cost` is not comparable with DV360 or Meta spend — verify before
  anyone sums across channels.** Verified 2026-09-16: CM360 media_cost totals
  2,538 against DV360 68,916 and Meta 36,418 for the same period. That is the
  shape of an ad-serving fee, not media spend. If CM360 is serving impressions
  that were bought in DV360, then adding the two both double counts the
  delivery and mislabels the money. `reporting.v_ad_performance_daily` will
  happily add them, so this needs an answer before it goes on a dashboard.

**DV360**

- **Repointed to a new table set on 2026-10-13.** Keboola created
  `fct_dv360_lineitem`, `_creative`, `_geo`, `_inventory`, `_placement`,
  `_timeofday`, `_reach`, `_floodlight` and `_youtube` alongside the old
  `fct_dv360_*_daily` tables. **The schemas are identical** — every column name
  and type matches — so repointing was one line per staging view.
- **The old tables carried ONE day; the new ones carry FOURTEEN.** The backbone
  went from 72 rows to 1,581, placement 12,584 → 119,123, inventory 1,047 →
  308,362, and `fct_dv360_geo_daily` had literally **one row** against 37,198.
  `fct_dv360_inventory_daily` had already stopped updating.
- **A naming collision disappeared with it.** The old Keboola names were
  identical to this project's own mart names — `dv360_marts.fct_dv360_placement_daily`
  and `kebooladv.fct_dv360_placement_daily` — which is what forced six refs to
  be dataset-qualified. The new names do not collide.
- **`fct_dv360_audience` is new**, 529,923 rows, and has no equivalent in the
  old set: audience Category by line item and day. It is the **only named
  audience data in the warehouse** — Google Ads gives criterion ids with no
  names, Meta and TikTok give nothing. **IMPRESSIONS ONLY**, no spend or clicks,
  and **non-additive across categories**: one impression can match several
  segments, so `v_audience_daily`'s shares sum to more than 1 by design.
- `Impressions` is FLOAT64 in the audience table and INT64 in the others, so
  staging casts it — the same trap the CM360 move sprang.

**CM360**

- **Moved dataset on 2026-10-12.** The `kebooladv` CM360 tables were dropped and
  recreated in **`keboola_cm360`**. This broke the three staging views in one
  run, which is how it was found. It was not a cosmetic move — the extract had
  been frozen since 2026-09-28 in the old location and is fresh daily in the
  new one, with roughly seven times the rows:
  `cm360_hourly` 11,804 → 82,413, `cm360_reach` 136 → 439,
  `cm360_floodlights` 23 → 2,026, plus `cm360_united` at 235,821.
  `cm360_standard_table` is gone.
- **`cm360_united` is new and changes two long-standing gaps.** It is daily
  rather than hourly and is the first CM360 source to carry **names** —
  advertiser, campaign, site, placement, ad, creative — on the same row as the
  metrics. `seed_site` was only ever needed because no table had a site name; it
  is now a fallback, contributing `channel_group` and `is_premium` and nothing
  else. It also carries **country and city**, the first CM360 geography here.
- **`cm360_floodlights` replaces `cm360_standard_table` as the conversion
  source, and is far richer.** The old table gave one collapsed
  `totalConversions`. This one has activity and activity group, revenue, and the
  **view-through / click-through split**. It also carries `advertiserId`, which
  the old one did not — that absence is the entire reason
  `stg_cm360_advertiser_bridge` exists.
- **The new tables deliver counts as FLOAT64**, where `kebooladv` gave INT64.
  Staging casts `impressions`, `clicks`, `viewable_impressions` and
  `video_views` back to INT64 — without that the incremental marts fail on
  insert ("type FLOAT64 ... cannot be inserted into column impressions, which
  has type INT64") and the warehouse would store counts as floats, which no
  other channel does. `media_cost` stays FLOAT64; it is money, not a count.
- Everything else about CM360 is unchanged, including the **unresolved
  `media_cost`** question. Moving dataset did not change what that column means.

**Meta**

- Weld lands ~137 tables; 14 are declared and the rest are ignored.
- **Fourteen action types were spending money unmapped until 2026-10-13.** They
  were found by listing every distinct `action_type` in
  `ad_roas_insight_actions` — 158 values, against 43 in the seed. The seed
  claimed `APP_INSTALLS` was "not present in current data"; `mobile_app_install`
  has **2,472 rows**. Also newly mapped: app activations (7,201), photo views
  (6,676), grouped leads (4,667), app store visits (3,631), registrations
  (3,554), in-app purchases, wishlist adds and four messaging actions. The
  canonical metric list went 43 → 57, and `v_ad_daily` gained the columns
  automatically because the pivot is generated from the same array.
- **Three of the new ones OVERLAP existing metrics and must never be summed with
  them**: `n_leads_grouped` with `n_leads`, `n_app_activations` with
  `n_app_installs`, and `n_app_purchases` with `n_purchases` (in-app vs web).
- Meta reports purchases under seven identical aliases. `seed_action_type` keeps
  one; `assert_meta_alias_leak` watches for the others getting through.
- "Results" is not a field. It resolves from the ad set's `optimization_goal`
  via `seed_result_type`. A goal missing from the seed means NULL results for
  real spend, which is why that one *is* an assertion.
- Three of the five breakdowns have no `ad_id`, so those rows cannot be labelled
  below account level. Sized in `v_data_gaps`.
- **`facebook_ads_weld.age_gender` is the one demographic source with a campaign
  key**, and `meta_reporting.v_age_gender_daily` is the only Meta demographic
  view that can be labelled with a campaign. It does not follow the connector's
  `demographics_*` naming, which suggests a hand-built Weld model rather than a
  standard sync — treat it as something that can change without notice, because
  it already has twice.
  - **2026-10-02:** arrived as **rolling 7-day windows**. No `date` column, every
    row spanning `date_start..date_stop` = 6 days, a new window opening every
    day, so each day appeared in seven rows. An unfiltered `SUM(spend)` returned
    29.2M against a true ~4M. Staging kept only Monday starts, which tile the
    calendar exactly once — a reduction, not a sample. The numbers themselves
    were exact: verified over Sep 2-29 against `ad_roas_insight`, every campaign
    ratio 1.000 and diff 0.00.
  - **2026-10-12:** Weld switched it to `time_increment: 1`. The schema changed
    with it — `date_start` and `date_stop` gone, replaced by a single `date`.
    Verified: 600,800 rows, 105 days from 2026-06-30, spend 4,456,568.88, about
    42k/day against the 37,867 measured for one September day. The Monday filter
    and the weekly mart are gone, and the view now rolls up to calendar months
    and carries `spend_eur` — neither of which weekly grain allowed.
  - If it ever reverts, `date_start`/`date_stop` reappear and
    `stg_meta_age_gender` fails on a missing column, which is louder than any
    assertion. `assert_meta_age_gender_grain` now watches for duplicates instead.

**Google Ads**

- **Geography landed 2026-10-12.** `v_geo_daily` carries `location_type`, and
  the two values are NOT symmetric — measured from 2026-09-01,
  `LOCATION_OF_PRESENCE` is 5,189,208.84 across 88 places while
  `AREA_OF_INTEREST` is 372,461.32 across 50, i.e. 6.7%. Presence is where the
  user physically was and covers all delivery; interest exists only where the
  query named a place, which most do not. **Default to presence.** Summing both
  overstates by ~7%; charting interest alone shows 7% of spend while looking
  like a complete map. Names resolve through `geo_target`, a 274k-row global
  reference list; `dim_gads_geo` is built from delivery instead so only places
  that actually ran appear, and unresolved ids surface as `gads_geo_without_name`.
- **Ad-group bid settings** are now folded into `dim_gads_ad_group`, with the
  same caveat as campaign bidding: no date, so it is today's setting stamped on
  every historical row. `effective_target_cpa_source` says whether a target was
  set on the ad group or inherited from the campaign.
- **Search terms and keyword history landed 2026-10-12.** Both tables had been
  syncing daily and sitting unread until a source audit found them — the same
  way `youtube_ads` turned up. `gads_reporting.v_search_terms` answers what
  people actually typed and flags terms nobody has added or negated
  (`needs_decision`, sized in `v_data_gaps` as `gads_search_term_undecided`).
  `gads_reporting.v_keyword_daily` gives keyword performance over time with
  Quality Score attached as a **label** — filter on it, never chart it over
  date. The score has no history, so today's value is stamped on every past row.
- **`google_ads.youtube_ads` is not a YouTube table.** It is campaign x day x
  `ad_network_type` across all seven channel types — SEARCH, PERFORMANCE_MAX,
  DEMAND_GEN, VIDEO, DISPLAY, MULTI_CHANNEL, SHOPPING. YouTube is only where
  the video columns stop being NULL. Filter on `ad_network_type`, never on the
  table name.
- **Its `cost_micros` duplicates `campaign_stats` exactly.** Verified 2026-10-02
  over September: 23,575 campaign-days, zero differing, both totals
  5,240,904.57 to the cent. `stg_gads_campaign_network_daily` does not select a
  spend column at all, which is the only reliable way to stop someone unioning
  the two. `fct_gads_campaign_daily` stays the single Google Ads money source.
- It is read for **seven columns that exist nowhere else**: the four video
  quartile rates, `video_trueview_views`, `engagements` and
  `all_conversions`(+`_value`). Checked 2026-10-05 — the only video or
  engagement column in `campaign_stats` is `video_views`.
- **The quartile rates have a denominator that is not in the feed.** Solving for
  the value that makes all four quartiles whole gives video impressions, not
  `impressions`: 561 where impressions is 571, 1,435 where impressions is 1,838.
  Tested across every channel type, `impressions` works for 230 of 7,971 VIDEO
  rows (2.9%), which is coincidence. So the rates are correct at their own row
  and cannot be summed, averaged or re-weighted, and no quartile count can be
  derived. Same treatment as `reach`.
- **It is not a replacement for anything.** `campaign_stats` has nine more days
  of history (107 vs 98) and carries device; ad group, ad, keyword, audience and
  budget data have no equivalent here. The right upstream fix is to add the
  seven columns to the `campaign_stats` pull and delete `youtube_ads`.

**TikTok**

- **Stopped 2026-09-29, resumed 2026-10-13**, backfilling the gap — 72 days to
  today, nothing lost. Weld keeps full history, so an outage costs freshness
  rather than data. Contrast DV360 and CM360, where a stalled Keboola extract
  destroyed everything before 2026-09-28 permanently.
- Weld lands 41 tables and **21 of them carry identical metrics** — the same
  money at every hierarchy level, every time grain and every breakdown. Eleven
  are declared; the rest are derivable and would each become a second source of
  truth. The reasons are listed in `declarations.js`.
- **The ad-level report covers ~98.6% of spend.** Verified 2026-09-17:
  191,949.54 at campaign level against 189,210.58 at ad level. So there are two
  facts — `fct_tiktok_campaign_daily` is complete and is what `core` reads;
  `fct_tiktok_ad_daily` is the detail. Same split as DV360's creative gap, just
  smaller.
- **`currency` exists only on the `advertiser` entity.** No report table has one,
  so spend is unlabelled until `dim_tiktok_campaign` or `dim_tiktok_ad` is joined.
- `ad_daily_report` carries only `advertiser_id` and `ad_id` — campaign and ad
  group come from `dim_tiktok_ad`.
- **21 stored ratios** (`cpc`, `cpm`, `ctr`, `cost_per_*`, `*_rate`) are kept as
  `src_*` for audit only and recomputed in reporting, as everywhere else.
- `real_time_*` columns are TikTok's fast-updating estimates and they revise.
  Audit only.
- `skan_*` is iOS SKAdNetwork — a separate, privacy-limited attribution path.
  Never added to `conversion`.
- **Staging deliberately does NOT de-duplicate.** Verified 2026-09-17: rows equal
  distinct grain exactly. `assert_tiktok_grain` watches that assumption instead.
- `platform` is published at campaign level only, so those breakdown rows carry
  no `ad_id`.

**Google Ads**

- **Live**, and the only source that **soft-deletes rows.** Fourteen `google_ads`
  tables carry `_weld_deleted_at`; every staging view over them filters
  `_weld_deleted_at IS NULL`. Checked 2026-09-23: no other source has the column.
- **Performance Max reports at campaign level and nowhere below** — 1.17M of
  5.0M spend over 30 days, roughly a fifth. `core` therefore reads
  `campaign_stats`, and any later ad-group model is incomplete by construction.
- **Weld rewrites a rolling 31-day window**, because Google keeps attributing
  conversions for weeks. Measured 2026-09-23: every day back to 23 August was
  re-synced that morning, and each earlier day was last touched exactly 31 days
  after it happened. `constants.WELD_LOOKBACK_DAYS = 35` records it. Nothing uses
  it yet — every mart is a full rebuild — but it is the number an incremental
  model must reload once ad or keyword volume forces one.
- **An ad is identified by `ad_group_id + ad_id`**, never `ad_id` alone: 10,800
  ad IDs appear in more than one ad group. Relevant in phase 2.
- Entities are one row per id, so staging does not de-duplicate.
  `assert_gads_grain` watches that.
- **Achieved impression share is NOT synced.** The only `impression_share`
  columns in the entire dataset are `target_impression_share_*` on
  `campaign_bidding_strategy`, which are bidding SETTINGS. Impression share, and
  impression share lost to budget or rank, are Google's most distinctive metrics
  and none of them is available. Weld ask.
- **`conversion_action` and `asset` appear in zero tables**, so there is no
  per-conversion-type breakdown and Performance Max cannot be opened up at all.
- Google is the only channel that gives a booked **budget**, real **flight
  dates** and Google's own **recommended budget** — `gads_reporting.v_pacing`
  exists because of that and has no equivalent elsewhere.
- Budgets can be **shared across campaigns**. Where `is_shared_budget` is TRUE,
  `budget_amount` belongs to the group and campaign-level utilisation is
  meaningless. Listed in `v_data_gaps`.
- Budget and bidding tables have **no date column** — they are current state, so
  pacing applies today's budget to historical spend.
- History starts 2026-06-21.
- Weld finishes syncing between 00:15 and 02:15 UTC, so the 06:00 Bucharest
  schedule (03:00 UTC) always picks up a complete sync.

**Teads**

- **Landed 2026-10-30**, the sixth channel. Two Keboola tables,
  `teads_daily` and `teads_uv_daily`, and nothing else.
- **No dimension tables, on purpose.** Teads is bought as managed insertion
  orders: there is no account hierarchy and no entity endpoint. One flat table
  carries seat, advertiser, campaign, line item and creative names beside their
  ids, so the names are carried on `fct_teads_creative_daily` itself. A
  `dim_teads_campaign` would have this table as its only source and a join to
  get back what was already on the row.
- **The first source in the project with a load timestamp.** `extracted_at`
  means staging can de-duplicate on **newest wins** instead of the largest-wins
  workaround every other Keboola source needs. That matters beyond tidiness: a
  figure a platform revises DOWNWARD is handled correctly here and on no other
  channel.
- **Whether the extraction appends is unsettled.** On 2026-10-29
  `teads_uv_daily` held 4,880 rows for 2,972 distinct grain keys across 3
  extractions, 39% inflation. On 2026-10-30 it held 2,851 rows for 2,851 keys
  with one extraction, and `teads_daily` 3,175 for 3,175. Both exactly clean.
  Either the load was switched to replace, or the 29th was a backfill; nobody
  told us. Staging de-duplicates anyway — **a deliberate exception** to the
  rule that this repo does not de-duplicate pre-emptively, because that rule
  turns on the tiebreak being *arbitrary* and `extracted_at` is not. On a clean
  table the QUALIFY is provably a no-op. `v_data_gaps.teads_duplicate_rows`
  shows zero today and is how a relapse becomes visible.
- **Two money columns, and which one is spend is settled.**
  `budget_delivered` equals `MASTER_TABLE` **exactly, to the cent, on all 15
  days from 2026-10-01 to 10-15**; `budget_spent` matches on 8 of those and
  runs 6-10% low from 10-09 to 10-15. Delivered is reported as `spend`. Spent
  is a real but different measurement, carried for audit and sized in
  `v_data_gaps` as `teads_budget_columns_disagree`.
- **The 30-day total nearly got this wrong.** Summed over the window the two
  columns came out at 1.019 and 0.977 against `MASTER_TABLE` — a 0.4pp margin
  that looked like a coin flip. The day-by-day view showed 15 exact matches.
  **Reconcile a new source day by day before you reconcile it in total**; a
  constant daily offset and a percentage error are indistinguishable once
  they are added up.
- **`MASTER_TABLE` does not have line item `1492085`, and that is the whole
  gap.** From 2026-10-16 `budget_delivered` runs above `MASTER_TABLE` by a
  near-constant 45-48 EUR a day — a fixed amount, not a rate. Checked day by
  day against that line item's own spend over all 14 days it ran, 2026-10-16
  to 10-29: **the residual is 0.00 on every single day**, including the
  partial 29th. It is not most of the difference, it is all of it, and
  nothing else contributes on any day.
- **It is probably a name-matching failure, and it is NOT settled that
  `MASTER_TABLE` is wrong.** 1492085 is spelled `Feed Singe Image`, missing an
  `l`; its sibling 1492086 `Article Single Image` started the same day on the
  same campaign and IS in `MASTER_TABLE`. But a Feed placement appearing
  alongside an Article placement is also what added value looks like, and if
  1492085 is not billable then `MASTER_TABLE` excluding it is correct and this
  warehouse is the side overstating client spend. **Ask whoever owns the
  campaign whether 1492085 is billable before calling it a bug.**
- Either way, **Teads spend here reads ~46 EUR/day above Teads spend in
  `MASTER_TABLE` from 16 October.** Anyone putting both on one slide will see
  it.
- **`campaign_currency` arrived 2026-10-30.** Before that the channel had no
  currency column at all, the same position CM360 is still in. It is read from
  the source, not asserted. Measured over the full window: one value, EUR.
- **No conversions of any kind.** The feed carries delivery, money and Moat
  viewability and nothing attributed, so `conversions` is NULL in `core`.
  `billable_events` is a billing count and is deliberately not promoted into
  it.
- **Viewability is the real rate here.** Teads delivers Moat's measurable
  denominator, so `viewable_rate` is viewable / measurable. The CM360 column of
  the same name divides by impressions because its feed has no denominator, and
  reads lower. They are not comparable.
- **`completion_rate` is also the real one** — completes / video_STARTS. Every
  other channel divides by impressions because none of them delivers a start
  count. Same column name, different measurement.
- `unique_viewers` is non-additive and quarantined in `fct_teads_reach_daily`
  with nothing additive beside it, the same defence as the DV360 and CM360
  reach facts. Never blend `v_reach_daily` with `v_daily` in Looker.
  `billable_event` stays in its grain although no creative-day currently
  carries two values — removing it would turn a future second billable model
  into silent double-counting.
- **The unique-viewer feed runs 2 days behind the delivery feed** — 2026-10-27
  against 2026-10-29, measured 2026-10-30. `assert_source_freshness` will fail
  on `Teads / unique viewers` at the one shared 2-day threshold. That is the
  threshold working, not a tolerance to add. History starts 2026-09-30 on both.

**Taboola**

- **Landed 2026-11-05**, the seventh channel and by far the smallest: 289
  delivery rows over 44 days, 9 delivering campaigns, **one advertiser**
  (`tdg-e-onromania-sc`). Native advertising, bought CPC.
- **It bills in USD — the only channel here that does.** Everything else is
  EUR or converts from RON. That is why `FINAL_TABLES.MonthlyExchangeRate`
  gained `ExchangeRateUSD` and `ExchangeRateCZK` columns the same day, and why
  `stg_fx_monthly` now unpivots instead of hard-coding RON.
- **The source stores RON per unit, not units per EUR.** The monthly email
  gives 5.3449 RON/EUR and 4.7943 RON/USD; staging derives USD per EUR as
  5.3449 ÷ 4.7943 = **1.1148**, which is the cross-rate on the same email.
  Storing the derived number instead would be a second figure that can drift.
- **September and October 2026 have no USD rate**, so 72% of Taboola spend
  ($11,318.03 of $15,801.83) lands with `spend_eur` NULL. That is the designed
  behaviour — NULL means not convertible, never zero — and it is sized in
  `v_data_gaps` as `core_spend_without_fx_rate`. Two numbers typed into
  `MonthlyExchangeRate` close it.
- **`date` is a STRING carrying a time part** — `'2026-11-04 00:00:00.0'`.
  `SAFE_CAST(date AS DATE)` returns NULL on all 289 rows; `SUBSTR(date,1,10)`
  parses all 289. Any ad-hoc query needs the substring.
- **No conversions, although every campaign bids MAX_CONVERSIONS.** The feed
  carries clicks, impressions, visible impressions and spend and nothing
  attributed, so `conversions` is NULL in `core` — the same position Teads is
  in. Worth asking Keboola for, since the campaigns optimise for it.
- **No advertiser name.** `advertiser_id` is a slug and there is no name
  column anywhere in the feed, so the cross-channel report groups this client
  under `tdg-e-onromania-sc` until `seed_client_name_map` has a row for it.
- **`visible_impressions` is a real viewability count**, like Teads and unlike
  CM360 — 57–72% by month.
- **No `extracted_at`**, so there is no load timestamp to de-duplicate on.
  Verified clean on 2026-11-05: 289 rows for 289 distinct (date, campaign)
  keys. Staging therefore does NOT de-duplicate; the `uniqueKey` assertion on
  `fct_taboola_campaign_daily` watches that assumption instead.

**Adform**

- **Landed 2026-11-05**, the eighth channel. One table, 1,600 rows over 47
  days, **one client (HORNBACH RO)**, four campaigns, 24 line items, EUR.
  Grain is day x campaign x line item.
- **Better shaped than most sources here**: `date` is a real DATE, the
  currency is EUR so nothing converts, the client is stated by NAME on every
  row (Taboola gives only a slug), and it carries `unique_reach`, which only
  DV360, CM360 and Teads otherwise do.
- **It duplicates inside a recent window, in two different ways.** 1,600 rows
  for 803 grain keys. 725 extras are byte-identical and fall to `SELECT
  DISTINCT`. The remaining 72 keys carry rows that DIFFER, all between
  2026-10-30 and 11-05:
  - **66 keys have one row exactly double the other** — to the unit, on
    impressions, clicks, cost and both campaign_unique columns. Exact 2.000x
    on 66 independent keys is arithmetic, not restatement. The smaller row is
    kept.
  - **6 keys have some other ratio** — line item 15048079 on 11-05 reads 3,665
    against 9,589, a factor of 2.62. That is two readings of a day still
    filling, and there the larger row is kept.
- **The de-duplication rule is therefore conditional**, not a blunt MIN or
  MAX: a blunt MIN would undercount the six still-filling days, a blunt MAX
  would double 66 of them.
- **What settled it** was continuity across the boundary. Clean days 26–29 Oct
  run 58,964 / 53,491 / 70,979 / 75,489. Keeping MIN gives 45,340 and 36,209
  on 30–31 Oct, continuous; keeping MAX gives 90,680 and 72,418, a step-change
  landing exactly on the day the duplication starts. Delivery does not double
  on the day an extractor misbehaves.
- **This is an inference, not confirmed by Adform.** Nobody has compared it
  against the Adform interface. If that comparison happens and disagrees, the
  fix is one CASE expression in `stg_adform_daily`.
- `unique_reach` is **line-item scoped**, not campaign scoped — verified
  2026-11-05, five line items on one campaign-day carry five different values.
  It is quarantined in `fct_adform_reach_daily`, like every other channel's
  reach. The two `impressions_campaign_*` columns ARE campaign-scoped and are
  repeated on every line item of that campaign, so summing them multiplies by
  the line item count.
- `adCreativeType` is a single value, `Pixel Tag`, on all 1,600 rows. Staged
  so a second value would be visible, not because it is useful yet.

**ChatGPT Ads**

- **Landed 2026-11-06**, the ninth channel. Three tables, 16 accounts (7
  delivering), 2026-10-07 to 11-05. Clean: 448 rows for 448 (date, ad) keys
  and 206 for 206 (date, campaign, country) keys.
- **The first channel whose currency varies BETWEEN ACCOUNTS.** 12 bill in
  RON and 4 in EUR. Every other channel here is one currency throughout.
- **There IS a currency column, and no hand-written map should replace it.**
  `ad_accounts.currency_code` is fully populated, 16 of 16. It was reported as
  missing, and building a lookup instead would have been actively wrong:
  **two different accounts are both named `United Media Services`**, one EUR
  and one RON —
  `adacct_6a8c2610ec2c81a29fc6963af110f441` against
  `adacct_6abb85502ba48195b968b4fe63044044` — and two more differ only in
  capitalisation. A name-keyed map cannot represent that, and an id-keyed one
  would just be a copy of a source column, free to drift from it.
  `dim_chatgptads_account` flags the collision as `is_name_ambiguous`.
- **`currency` is asserted non-null** on both facts. Spend that cannot name
  its own currency cannot be converted, and the assertion says so rather than
  letting the money disappear from euro totals.
- **The two insight tables are the same money.** `insights_ad_daily` totals
  14,324.73 and `insights_campaign_country_daily` 14,324.69 over the same
  window — four cents apart on different roll-ups. Never union them; the
  country table is the ad table split by country. Country is published at
  campaign level only, so it carries no ad or ad group.
- **Everything converts today**: RON 13,381.14 → €2,503.53 and EUR 943.59
  straight through, zero rows without a rate.
- `ctr`, `cpc` and `cpm` arrive pre-computed and are staged with an `src_`
  prefix, audit only. The reporting layer recomputes them over the sums.

**LinkedIn**

- **Landed 2026-12-10**, the tenth channel, from Weld in `weld_linkedin_ads`.
  78 accounts, 2,288 campaigns, 28,847 delivery rows from 2020-01-23. Clean:
  28,847 rows for 28,847 (date, campaign) keys and 56,443 for 56,443
  (date, creative) keys, over the whole history.
- **NOT `keboola_linkedin`.** That dataset landed the same morning and is
  empty — ten tables, no delivery rows, and one account (`511096525`, USD,
  `BILLING_HOLD`) that appears nowhere in two years of LinkedIn history. The
  extractor was authorised against an account that has never run media.
- **The only channel the legacy `MASTER_TABLE` pipeline already covered**, so
  it is the only one with an outside figure to reconcile against. November
  2026, on the 48 campaigns both sides carry: cost 15,819.47 against
  15,820.16 (−0.004%), video views −0.02%, clicks +1.10%, impressions +1.45%,
  engagements +2.2%. Money agrees to 69 cents in a month; the delivery counts
  run slightly higher here because Weld re-syncs a rolling window and picks up
  LinkedIn's restatements, while the legacy pipeline wrote each day once.
  Fifteen campaigns are here and not there — 13 that never delivered at all,
  and 2 from CloudXEdge worth 70.00 USD. None is there and not here.
- **MASTER_TABLE has the currency wrong.** It stamps every LinkedIn row `EUR`.
  13 of the 78 accounts bill in USD — `514451305`, ProCredit Bank Romania,
  carries 3,615.78 "EUR" against Weld's 3,615.29 **USD** over 2026-02-01 to
  03-30. Never converted, only relabelled. This project reads the currency
  from the account and asserts it non-null.
- **Account coverage differs in both directions, and that is all the rest of
  the gap is.** Three accounts are in MASTER_TABLE only — 509590153 (RO-BMW),
  506699955 (Akcenta), 509592158 (RO-MINI) — all stopped by 2026-07-30, so
  anything needing them before 2026-08 has to read the legacy table. Going the
  other way, 529450129 (CloudXEdge, USD, 5,209.08), 526570823 (BCR Asigurari,
  894.89) and 557998072 (SSN, 350.00) are in Weld only over June–October.
- **`clicks` is NOT destination clicks.** LinkedIn's `clicks` is its
  *chargeable* click and counts reactions, comments, shares and company-page
  clicks too. Over 2026: 79,516 against 37,795 `landing_page_clicks`, and the
  ratio is set by the objective — 1.004 on WEBSITE_VISIT, 0.198 on
  BRAND_AWARENESS, 0.116 on ENGAGEMENT. `core.fct_ad_performance_daily` reads
  `landing_page_clicks`, the same decision as Meta's `inline_link_clicks`.
  Both columns are on the mart.
- **Second channel whose currency varies BETWEEN ACCOUNTS**, after ChatGPT
  Ads: 65 EUR and 13 USD. `MCCANNPR_1` is the name of two different accounts
  billing in two different currencies, so `dim_linkedin_account` flags
  `is_name_ambiguous` — group by `account_id`, never by name.
- **No soft deletes.** `google_ads` is the other Weld feed here and every one
  of its stats tables needs `_weld_deleted_at IS NULL`. The only `_weld_`
  column in this dataset is `_weld_synced`.
- **No reach.** LinkedIn publishes `approximate_unique_impressions` and it is
  NULL on every row, so there is no reach column rather than an empty one.
- **The creative feed is a COMPLETE split** — ratio 1.0000 on both cost and
  impressions over 2026. Unusual here: DV360's creative feed sits near 0.85
  and TikTok's ad feed near 0.986. It is still a separate fact and is never
  unioned with the campaign one.
- **Over the WHOLE history the creative fact is the larger of the two**, 1.0322
  on cost and 1.0475 on impressions, because it carries 128 creatives whose
  campaigns LinkedIn no longer returns as entities — so they are missing from
  the campaign feed too. 2,237 of its 56,443 rows cannot reach an account and
  have no currency; **every one is dated 2025-08-26 or earlier and none is in
  2026**. That is 3.15% of all-time cost and 0.00% of 2026. `cost_eur` is NULL
  on them rather than wrong.
- **The API and the UI disagree about the word "campaign".** API
  `campaign_group` is what the UI calls a campaign; API `campaign` is what the
  UI calls an ad group. This project follows the API throughout and carries
  `campaign_group_name` so a screenshot can still be matched.

**Cross-channel**

- Reach is non-additive in all three channels and is never joined to an
  impression fact. Each channel's reach has its own isolated table and, in
  DV360's case, its own view. Do not blend it with a delivery source in Looker.
- `core.fct_ad_performance_daily` carries a `conversions` column whose meaning
  differs per channel, so every row also carries `conversions_definition`.
  Show them together or not at all.
- Advertiser names do not match across channels. `seed_client_name_map`
  resolves them; until it is populated, `is_client_unmapped` is TRUE and the
  cross-channel report groups a client under each channel's own spelling.

---

## Conventions

- A metric a channel does not measure is `CAST(NULL AS ...)` in the core union,
  never `0`. Zero means measured as zero; NULL means not measured.
- Every branch of a union casts explicitly. Do not rely on BigQuery's supertype
  coercion to line up types.
- Facts are partitioned on `date` and clustered on the columns Looker filters.
  Where `requirePartitionFilter` is on, downstream models filter with
  `${constants.allPartitions()}` rather than an inline literal.
- Marts are internal. Looker Studio connects to reporting views, never to a
  mart and never to staging.
- Names carry no version suffix.
- **No backslashes in `.sqlx` SQL bodies.** How a `.sqlx` body treats escape
  sequences is not worth betting a silently-NULL column on, and we lost a run
  to exactly that. Write `[0-9]` not the `d` shorthand, `[.]` not an escaped
  dot. There are zero backslashes in any `.sqlx` file and it should stay that
  way. Backticks are out for the same reason — that is why `constants.schemaOf()`
  exists rather than an inline `CREATE SCHEMA`.
- Every statement in a `type: "operations"` block ends with a semicolon, and
  multiple statements are separated by `---` on its own line.
- **`USING` merges only the column it names.** Chain two joins where the second
  table also carries an earlier join key and that key exists twice on the left
  side — `Column x in USING clause is ambiguous`. `dim_tiktok_ad` hit this
  because `stg_tiktok_ad_group` carries `campaign_id` and `advertiser_id` as
  well as `adgroup_id`. Where a dimension fans out from one spine table, use
  explicit `ON` and anchor every join to that spine.

---

## What changed in the port from `all_scripts/`

- `CREATE OR REPLACE` everywhere became typed Dataform actions, so dependency
  order comes from `ref()` instead of from the order you run four files in.
- Mart object names gained their channel: `dim_line_item` →
  `dim_dv360_line_item`, `dim_advertiser` → `dim_cm360_advertiser`,
  `fct_placement_daily` → `fct_cm360_placement_daily`, `dim_ad` →
  `dim_meta_ad`, and so on. Reporting view names are unchanged — those are the
  contract with Looker Studio. The old tables left behind by the Weld scripts
  can be dropped once the new ones are verified.
- Meta's reporting view moved from `meta_marts` to `meta_reporting`, so all
  three channels have the same four-layer shape.
- `DECLARE` + `EXECUTE IMMEDIATE` for the Meta pivot is gone, replaced by
  compile-time generation from `includes/meta_actions.js`.
- The two hand-maintained CM360 and DV360 seed tables changed from
  `CREATE OR REPLACE` to `CREATE TABLE IF NOT EXISTS`. The old scripts would
  have wiped hand-entered rows on every run.
- `WELD_Meta_Validation.sql` became four assertions and part of
  `reporting.v_data_gaps`, so the checks run on every build instead of when
  someone remembers.
