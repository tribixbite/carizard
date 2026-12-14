# carizard

An hourly used-car listings watcher for 3-row AWD hybrids (mainly the 2021+ Toyota Sienna) around Grand Rapids and Detroit, MI. It reads cars.com, Carvana, CarMax, Autotrader, Edmunds, Driveway and AutoTempest, judges each listing against the criteria below, keeps a sales history, and publishes a filterable inventory page.

**Live inventory page:** https://carizard.win/ (rebuilt after every hourly run).

## Criteria

**Criteria:** 3-row and AWD. Over 25 mpg combined. 2nd-row captain's chairs, with room for 3 car seats (2 in the captain's chairs, 1 in the 3rd row). An IIHS TSP/TSP+ award for that model year **or** a 5-star NHTSA overall rating. Blue preferred, silver allowed. No Kia, Mazda, Volvo, Palisade, light grey, or white minivans. Within 50 mi of GRR (49506) or DTW (48242), or online delivery.

**Update 2026-12-03:**
- An **8-seat Sienna** (2021+) now counts. Its 2nd-row middle seat lifts out and leaves two outboard seats with a walk-through, though a seat base stays on the floor (r/ToyotaSienna owner reports). Every 2021+ Sienna AWD trim qualifies whichever seating it has.
- An 8-seat **Highlander, Grand Highlander, Ascent or Santa Fe** still doesn't count. Their 2nd row is a 60/40 bench with a fixed middle.
- "Cool" colors (red, green) are acceptable alongside blue and silver.
- Toyota **Heavy Metal** and **Predawn Gray Mica** are allowed. Other grays (Cement, Magnetic Gray, Magnetite Gray) stay excluded.
- An hourly watcher (`watch/watch-listings.ts`) re-runs these searches; see "Hourly listings watcher" below. Price under $55k all-in: vehicle + dealer fees + shipping, before tax, title and plates.

**Sources:** cars.com searches (49506 and 48242, 50 mi) and their detail pages; Carvana filtered search (AWD, blue/silver, 6–8 seats, over 25 mpg); NHTSA 5-Star API; IIHS TSP lists for 2020–2026; listing photos checked by eye for seating. All data is from 2026-12-03.

**"Deepwater Blue Pearl"** is a Chrysler/Dodge/Ram paint, and no qualifying 3-row AWD vehicle offers it. The closest colors are Toyota **Blueprint** (dark navy) and Hyundai **Atlantis Blue**.

**Prices:** cars.com "all-in" = vehicle price + $280 MI doc fee + $24–34 CVR fee, as the dealer posts it. Carvana's shipping depends on the buyer's location. Carvana quotes shipping to the buyer's location at checkout. The search-tile data showed feesMinusShipping = 0.

## Safety ratings used
| Model / years | IIHS | NHTSA overall (AWD) |
|---|---|---|
| Sienna 2021–23 | TSP+ | 5★ |
| Sienna 2024 | TSP+ (2023 criteria); TSP (2024 criteria) | 5★ |
| Sienna 2025 | TSP | 5★ |
| Sienna 2026 | not yet awarded | 5★ |
| Highlander Hybrid 2020 | TSP (with specific headlights) | 5★ |
| Highlander Hybrid 2021–23 | TSP+ | 5★ |
| Highlander Hybrid 2024–25 | TSP | 5★ |
| Highlander Hybrid 2026 | none | 5★ |
| Grand Highlander Hybrid 2024 | **no award** (small-overlap: Acceptable) | **Not Rated** → excluded |
| Grand Highlander Hybrid 2025–27 | none | 5★ |
| Santa Fe Hybrid 2025–26 (built after Nov 2024) | TSP+ | 2025: 4★, 2026: 5★ |

## Hourly listings watcher (added 2026-12-03)

`watch/watch-listings.ts` (bun) re-runs these searches every hour from cron via `watch/run-watch.sh`.

**Searches:**
- **cars.com:** Sienna 2021+, Highlander Hybrid 2020+, Grand Highlander Hybrid 2025+, Santa Fe HEV 2025+ and Ascent 2025+, each within 100 mi of 49506 and 48242, up to $55k.
  - Every results page is read. cars.com serves 24 listings per page and ignores `page_size`; until 2026-12-07 the watcher stopped after the first 24 of each search.
  - Dealers outside the radius who ship (cars.com's "shippable" cards: `isaContext` `STANDARD_SHIPPABLE`, with `shipPrice`) are accepted, with the shipping fee added to the all-in price ($1,500 estimated when the fee isn't stated). None appeared in the Sienna searches on 2026-12-07. The "nearby" cards cars.com appends past the radius, with no shipping offer, stay excluded. Fetched with headless Chromium using a phone user-agent.
- **Carvana:** AWD Siennas in any colour, plus AWD Highlander/Grand Highlander hybrids, Santa Fe and Ascent in the allowed colors. Fetched with the local Kitesurf engine over CDP.
- **Green Siennas nationwide (from 2026-12-08), for the sales history:** every used green 2021+ Sienna in the US, any trim, drivetrain or price, on cars.com (`exterior_color_slugs[]=green`, `maximum_distance=all`; 71 cars), Autotrader (`extColorsSimple=GREEN`, `searchRadius=0`; 92) and Carvana (colour Green); about 125 VINs in all. The criteria still apply to them as to any listing; they're tracked so every green Sienna's listing and sale is recorded.
- **Other sources (Siennas only, `watch/sources.ts`):**
  - **CarGurus, TrueCar and eBay Motors** through AutoTempest's results feed (JSON, 100 mi of each ZIP, AWD). The feed has no colour, so a Sienna seen only there is ranked as if it needs a repaint. Requests are signed with a constant from AutoTempest's own web bundle; if they change it, the search shows up as an error in the log.
  - **Autotrader** through headless Chromium (100 mi, AWD), reading the page's schema.org listing data. Distance is computed from the dealer's ZIP: dealer ZIPs are geocoded through zippopotam.us and cached in `watch/zip-cache.json`, and the two search centres are hard-coded.
  - **Driveway** (Lithia's national store) through its public search API. Every car ships; the fee is in the data and is added to the all-in price.
  - **CarMax** (from 2026-12-08) through its own search API, called from a carmax.com tab in the LAN phone's Chrome (Akamai blocks curl). All ~525 Siennas nationwide come back in 6 calls; the 2021+ ones (~360) are kept. Each has CarMax's exact transfer fee to the Grand Rapids (Kentwood) store, which is added to the all-in price; fees seen ran $199–$1,399. Cars CarMax won't transfer ("Only at …") are outside the radius and rejected. Also: listing date, reserved (pending), single-owner and rental/fleet history, colour, interior and features. Runs every hour.
  - A VIN listed on several sites is kept once.
    - A sighting within reach wins first. A car Edmunds shows 498 mi away that Driveway ships counts as Driveway's.
    - Otherwise by source: cars.com, CarMax, Carvana, Driveway, Autotrader, Edmunds, then AutoTempest's feed.
    - Search-centre distance only breaks ties within one source; until 2026-12-08 it decided between Edmunds and Driveway, and 17 matches' prices flipped every 3 hours.
    - Missing facts (colour, interior, listing date, location, CPO, market verdict) are filled from the other listings, and the page and Discord card say "also on …".
  - An Edmunds card that gives no distance doesn't pass the radius rule (out-of-area delivery cars appear in its 100-mile search).
  - **Edmunds** through a dedicated LAN phone's real Chrome (since 2026-12-10 a Saga at 192.168.0.202:5555, set in `run-watch.sh`; the code's default is the Galaxy Note10 at 192.168.0.55, offline that day). The Saga's port is pinned with `adb tcpip 5555`, which lasts until it reboots; after a reboot, take the new wireless-debugging port from its Settings and run `adb -s <ip>:<port> tcpip 5555` again. Its DevTools socket is forwarded over adb, and Chrome is started if it isn't running. Edmunds also lists CarMax's national stock marked "Transfer available from XX to MI"; when the CarMax source itself misses such a car, an estimated $1,999 transfer is added (the highest CarMax quote seen). Cards also give "Certified Pre-Owned: Yes/No", "Listed since" and whether dealer fees are included.
  - Edmunds runs every 3 hours (about 11 minutes for 6 pages of 21 per ZIP); `--edmunds` forces it. Between its runs its listings are left as they were.
  - The phone must stay on the LAN, plugged in and awake (it is set to stay awake while charging). CarMax, Edmunds and the CarGurus colour fill share one tab per run. If adb shows the phone offline (after this box rejoins Wi-Fi), the watcher reconnects it, then falls back to a spare adb server on port 5038. If it's still unreachable, those searches are logged as failed and their listings are left as they were.
  - **CarGurus colours:** AutoTempest's feed has no colour. For a matching Sienna listed only there, the colour is read from CarGurus' details page (`/details/<listing id>`) in the phone's Chrome. That's at most 6 a run, cached per VIN in `watch/colour-cache.json`.
  - Checked on 2026-12-07 and not used:
    - TrueCar (loaded in the phone's Chrome but ignored the radius, its card distances didn't line up with its listings, and its bot check blocked the second page load; no qualifying Sienna).
    - KBB (the same inventory as Autotrader).
    - toyotacertified.com (its only VINs not already tracked were FWD).
    - CarGurus direct (the same data as AutoTempest).
    - Facebook Marketplace (ignores the search filters).
    - EchoPark (nearest Sienna 396 mi, none shippable).
    - Vroom (shut down).
    - The phone's Edge through the CFC bridge works too, but only while the phone is unlocked, so it isn't used for the hourly run.

**Filters:** the criteria above, with 8-seat Siennas allowed, Heavy Metal and Predawn Gray allowed, and fees estimated at +$314 where a dealer hides them. Listings priced under $1,000 ("call for price") are rejected.

**Vehicle history (from 2026-12-08):**
- cars.com's search filters `no_accidents`, `one_owner`, `clean_title` and `personal_use` each work as a query parameter, but cards carry no history text.
- So every 6 hours (`--history-flags` forces it) the local Sienna searches and the nationwide green one are re-run once per filter. A VIN in the filtered results has the flag. One the unfiltered search returned (inside the radius) but the filtered one didn't lacks it, or its report doesn't say.
- A flag once seen true stays true, and it turns false only after two passes in a row miss the car, since one shifting results page shouldn't cost $3,000–$10,000. Flags are kept by VIN in `watch/history-flags.json` and apply to every source's listing of that VIN.
- CarMax adds single owner and rental/fleet use.
- First pass: 196 VINs judged; 94 had all four flags.

**Sienna rules (from 2026-12-04):**
- Trims: XLE, Woodland, XSE or Limited only. LE and Platinum are dropped.
- **Trim is decoded from the VIN first** (`watch/trim.ts`), using Toyota's own Part 565 VIN filings on NHTSA vPIC (2021 H4-00, 2022 22-06-014-00, 2023 23-005-01, 2024 24-017-00, 2025 25-017-00). VIN position 4 is the grade:

  | Code | Grade | Code | Grade |
  |---|---|---|---|
  | A | XLE Woodland Edition (2022) | J | XLE Plus |
  | B | LE Plus | K | LE |
  | C | "Others" in 2023–24 (Woodland), XSE/XLE in 2025 | X | XSE |
  | D | XSE Plus | Y | XLE |
  | E | Platinum | Z | Limited |
  | G | **filed with no grade** ("Trim Level: -") | | |

  Position 5 is the drivetrain: S = AWD (AXLH45), R = FWD (AXLH40).
- When the VIN and the listing disagree, the VIN wins and the clash is shown.
- **Code G** (seen on cars.com LE, XSE and blank-trim vans) needs a second source, tried in this order:
  1. A hand-checked entry in `watch/trim-overrides.json`.
  2. The listed trim.
  3. The listing's own seller's notes.
  4. NHTSA vPIC (which also covers the other makes, cached in `watch/vin-cache.json`).
- **Seller's-notes parsing:**
  - It reads only the page title, `#sellers-notes` and `#features-and-specs`, never the reviews, ads or similar-listing cards, which name other trims.
  - It takes the grade that follows "Sienna", and gives no answer when the text names two different grades.
  - cars.com shows its Cloudflare challenge to headless Chromium and Kitesurf on detail pages (search pages pass), so the page is fetched two other ways:
    1. Firecrawl (about 3 s). The key comes from `FIRECRAWL_API_KEY`, else from `watch/firecrawl-api.key`, a gitignored file the hourly cron job reads, since cron doesn't load `~/.secrets`.
    2. The phone's Edge through the CFC bridge on port 18963 (about 20 s). It reuses one tab and leaves it on `about:blank`.
  - If both fail, the van stays "trim unknown", is left out of the Discord ranking, and is retried a day later.
- **Example:** the 2024 silver at $40,174 (5TDGSKFC3RS138311) is an **LE**, per its seller's notes ("2024 Toyota Sienna LE AWD"). It is now recorded as an override and excluded.
- Any colour is accepted. Blue or green is preferred; any other colour is marked *repaint*.

**Inventory** (`watch/inventory.json`, `watch/inventory.ts`):
- Every VIN any search returns is kept, matching or not, with its latest listing, the verdict and reason, and a price history (one point per change).
- Status: *active* when in this run's results. *Missing* when it wasn't returned although **every search that listed it in the last 2 days ran completely**; cars.com result sets vary from run to run, and 10 listings dropped out between two runs five minutes apart. *Gone* after 3 such runs in a row. Gone listings are deleted after 30 days (the sales history keeps them).
  - A search that hit its page cap, failed, or didn't run (Edmunds between its 3-hourly runs, `--only`) doesn't count. Until 2026-12-08 only the kept listing's search was checked, so a car on both cars.com and Edmunds went "sold" every few hours when cars.com briefly dropped it and came "back" with the next Edmunds run.
- Price drops are announced only when the asking price fell on the same source. All-in also moves when the kept source changes or a fee estimate is replaced; on 2026-12-08 CarMax's quoted transfers replacing Edmunds' $1,999 estimate were posted as "19 cheaper" before this rule.
- A search's first successful run builds a baseline: cars only it returned aren't announced as new (387 on 2026-12-08).
- **Source health:** each search's consecutive failures are kept in the inventory. At 3 in a row it's logged and named in the next Discord post with its error. Its recovery is posted too.
- "New" means a VIN passed the criteria for the first time ever, so a listing that drops out of one scrape and comes back is not announced again.
- A Carvana car with a purchase pending is tracked but not counted as a match.
- The first run migrated the old `watch/state.json`, which is no longer written.

**Output:**
- `Download/car-watch/inventory.html` on the phone: one self-contained page with the data inline, rewritten every run. It has photos, filters for model, matches/comparison/all/rejected and gone listings, sorting by value, price, miles, newest, year or biggest drop, search, NEW / price-drop / missing / gone badges, the Sienna rank and the price history. The filters are remembered in the browser.
  - **Search** (from 2026-12-09):
    - Words must all match, in any field: `blue awd leather`.
    - `"black leather"` matches only as a phrase, so black paint with gray leather doesn't count.
    - `-xse` excludes a word, and `blue, cypress` or `blue or cypress` give alternatives.
    - `interior:`, `paint:`, `trim:`, `drive:`, `dealer:` or `source:` limits a word to one field. A bare `awd`/`fwd` looks only at the drivetrain.
    - From 2026-12-10: `=leather` matches whole words only (not "leatherette"); `price<50k`, `mi<=30000`, `year>=2023`, `value<55k` and `days>30` limit numbers (`<`, `<=`, `>`, `>=`, `=`).
    - The page address keeps the filters (`#q=…&family=…&scope=…`), so a link opens the same view; a "Search tips" panel under the box lists the syntax.
    - The count line says when the model or listing filters hide matches ("120 match the search in all models and listings"), and tapping it clears them. Before this, "blue" under the default Sienna / used-matches view showed 11 cars, and nothing said 120 tracked listings are blue.
  - Each card shows the drivetrain: the listing's own words, otherwise "AWD (VIN)" for a Sienna or "AWD (search filter)" for Carvana.
  - Each card shows the interior: the listing's colour and material.
    - When the listing gives no material, the JD Power build record's seat material is shown when it names exactly one (marked "build record", only as an upgrade over the grade; 2 XSEs with the Premium Package show leather). Otherwise a Sienna's grade standard seats, marked "per grade": SofTex (Toyota's synthetic leather) on the XLE, XSE and Woodland, leather on the Limited and Platinum.
    - SofTex (Toyota's synthetic leather) is shown as "SofTex leatherette". A bare `leather`, `leatherette`, `softex` or `cloth` searches the interior only, so `leather` finds SofTex and leatherette too, and `=leather` (whole word) finds real leather only: 19 Limiteds and 2 Premium XSEs of 105 used matches on 2026-12-10.
    - A build record's material is used only when it's richer than the grade's standard seats: some records list a base style's cloth even for a Limited.
    - About 60% of listings gave no interior colour. From 2026-12-10 the watcher reads the colour from cars.com detail pages (`"interior_color"`) for used Sienna matches that lack one, 10 a run, each VIN once (cached in `vin-cache.json`). It uses the same Firecrawl → phone-Edge path as the seller's-notes trim lookup, so it costs about 130 Firecrawl credits to fill the backlog. The page's "Leather Seats" feature tag isn't used: dealers tick it for SofTex.
- `LISTINGS-WATCH.md` in the repo and `Download/LISTINGS-WATCH.md` on the phone. Both have photos and are overwritten every run.
- A new dated file in `Download/car-watch/` when a run finds new, cheaper or gone listings.
- A Termux notification for new listings and price drops of $500 or more.
- **Discord, only when something changed:**
  - Triggers: a Sienna matched for the first time, got $500+ cheaper, or went gone; the top 15 of the ranking moved; a green Sienna was listed or sold anywhere in the US; or a search started failing or recovered.
  - **Green Siennas card:** every green 2021+ Sienna newly listed (🟢) or sold/delisted (⚪) anywhere in the US, with year, trim, AWD/FWD, price, miles, paint, state, source and days listed.
  - One ranking card: the top 15 Siennas as one line each (link, price, miles, colour, distance, value score) with 🆕 / ⬇️ −$X / ▲n / ▼n against the previous post, plus a "sold or delisted" list.
  - A full card for each new or cheaper Sienna (link, year, trim, mileage, colour, all-in price, value score, seller and distance, seating, VIN, photo), up to 9.
  - Market verdicts are shown, not ranked: cars.com's badge (Great / Good / Fair Deal, plus "$X below the average market price" on Great Deals), Edmunds' "great/good/fair price, $X below market", and CarGurus' rating through AutoTempest. They appear on each ranking line and card and as an inventory-page badge, with a "Most below market" sort. When several sites list a car, the one that gives a dollar gap wins. Autotrader and Driveway give no verdict.
  - **New cars** (from 2026-12-09, the buyer's call): tracked and recorded, but never ranked, posted to Discord or sent as a phone notification.
    - A car is new when cars.com says "New", or the listing says neither and it has under 500 miles from a source that also lists new cars.
    - A titled used car with 10 miles (cars.com "Used", CarMax, Carvana, Driveway, Autotrader, Edmunds) counts as used.
    - Where they show:
      - The markdown page, in their own section.
      - The inventory page's "For comparison" filter, with a "new car" badge.
      - `history.db` (`vehicles.is_new`).
      - analysis.md's "New Siennas for comparison": price against list MSRP, and the price model's used twin with 10k miles.
    - Only the local cars.com searches list new cars, so these are all within reach.
  - **RAV4 Hybrid and RAV4 Prime** (from 2026-12-09, the buyer's call): tracked for comparison only, like new cars.
    - The RAV4 seats five in two rows, so it fails the 3-row rule.
    - Sources: cars.com (`rav4_hybrid`, `rav4_prime` and `rav4_plug_in_hybrid`, which holds the 2025+ Primes; both ZIPs, 50 mi) and Carvana (AWD, 36+ mpg, the same colours as the other models).
    - The same AWD, year (2021+), price, distance and colour rules apply. A RAV4 that passes them is recorded with the reason "2 rows (for comparison)" and appears under the page's "For comparison" filter. It is never a match, ranked, posted or notified.
    - RAV4s that fail another rule stay under "Rejected only" / "All tracked".
    - Gas RAV4s aren't tracked.
    - Every new 2027 Sienna in the US (`toyota-sienna-2027-new-us`, cars.com, any price, up to 25 pages; 262 listed on 2026-12-11), as comparables for a dealer negotiation. The local search's $55k cap and cheapest-first page limit had kept only 14.
    - Carvana's RAV4 search leaves out gray (from 2026-12-10): with gray it ran to 8 pages, past the 6-page cap, and the colour rule rejects grays anyway.
    - A colour taken out of a Carvana search is listed in that search's `dropped`. Its cars then end as "no longer searched" (`untracked`; `end_reason = 'untracked'` in history.db) instead of counting as sales. The 79 gray RAV4s marked gone at 21:07Z on 2026-12-10, before this existed, were corrected by hand. It isn't inferred from the filter, because Carvana's "Green" results include cars it labels black, silver and red.
    - analysis.md's "RAV4 Hybrid and Prime for comparison": AWD asking prices by year and grade, used and new (any colour, as the market sample), then the used ones that pass every other rule, cheapest first.
    - Safety: IIHS gave the 2021 RAV4 Prime a TSP (specific headlights) and the 2022–24 RAV4 a TSP. 2025–26 awards and NHTSA ratings weren't checked.
    - Highlanders stay hybrid-only (the buyer's call, 2026-12-09).
  - Ranking (value score, lower is better), recalibrated 2026-12-09 after a second audit (Fable) of the new-vs-used comparison:
    - **Price:** all-in price + 6% Michigan sales tax.
    - **Miles:** $0.12 per mile, the used-only price model's slope ($0.117).
    - **Warranty:** the used-up share of each Toyota warranty.
      - Full values: basic 3 yr/36k $600, powertrain 5 yr/60k $600, hybrid components 8 yr/100k $900.
      - Those total $2,100, about what Toyota's Platinum service agreement costs for a 2–3-year-old Sienna ($2,070–2,406 in owner quotes).
      - Until 2026-12-09 they totalled $8,500 ($1,500/$3,000/$4,000), about four times the cost of buying the coverage, charged on top of asking prices that already discount lost coverage. That overstated new and nearly-new cars' lead by about $4,000.
      - Each one counts the larger of miles used and time used, so coverage runs down smoothly instead of dropping at the gate.
    - **Age:** each model year's resale discount against a 2026, from the used-only price model: 2025 $2,340, 2024 $3,020, 2023 $3,690, 2022 $5,550, 2021 $6,370. This replaced a flat $900 per year, which undercharged a 2023–24 by about $1,000.
    - **ToyotaCare:** a new car is credited $350 for its 2 yr/25k free maintenance.
    - **Grade** (from 2026-12-10): each grade's market premium over an otherwise equal XLE is credited, from the AWD-only price model (323 used Siennas, R² 0.92): XSE $1,700, Woodland $2,250, Limited $3,450 (95% ranges ±$585, ±$843, ±$764). This values the extra equipment, the Limited's leather included, at what the market charges for it.
    - **History** and **paint:** as below.
    - **Effect:** the best used cars now score about $2k behind the best new 2026 XLE ($52.6k): the 2023 Limited at 32k mi scores $54.6k and the 2024 XLE Plus at 23k mi $55.7k. Before the change the gap was $5.3–5.7k. New is competitive because used Sienna asks are firm, not because new is cheap: used 2026 XLE AWDs at ~10k mi ask a median $49,354, against new from $49,997.
    - **Toyota Certified** (Gold): a 12-month/12,000-mile comprehensive warranty from the certified purchase, valued as a third of the basic warranty, and powertrain to 7 yr/100k from first use (toyota.com).
      - Until the audit a CPO car was credited a new car's coverage, which put a 2021 at 46k miles at #1.
      - Counted when the listing says certified and the dealer's name contains "Toyota" (cars.com, Autotrader). Also when Edmunds says "Certified Pre-Owned: Yes", or Driveway's `condition` is CPO (assumed to be Toyota's programme; unverified).
      - Other dealer certifications get no credit.
    - **History** from 2026-12-08:
      - Accident (or no report) +$3,000.
      - Accident history unknown +$750, which is the accident penalty times the ~25% of checked cars that weren't accident-free.
      - 2+ owners +$500.
      - Rental, fleet or other non-personal use +$1,000.
      - Title not confirmed clean +$10,000.
    - Warranty age is counted from April 1 of the model year, the middle of its sales year; listings don't give the in-service date.
    - Siennas over 100k miles are rejected outright, so they're left off the list.
  - A post pings only for a new or cheaper match, a new green AWD Sienna, or a search that just started failing. Anything else (a sale, a reorder, a green FWD listing) goes out silently, with Discord's SUPPRESS_NOTIFICATIONS flag. Runs where nothing changed don't post.
  - The webhook URL is in `watch/discord-webhook.url` (gitignored, mode 600); `DISCORD_WEBHOOK_URL` overrides it.
  - `--only=…` runs and `--no-discord` skip the post; `--discord-now` posts the current ranking regardless.

**Sales history (from 2026-12-08, `watch/history.ts`, `watch/history.db`):**
- An SQLite database that keeps every VIN ever seen; the inventory forgets gone cars after 30 days.
  - *vehicles*: specs and flags per VIN (year, trim, drivetrain, paint, interior, CPO, history, the verdict).
  - *episodes*: one row per stretch on the market, from first sighting to the run that declared it gone. That run is the sale or delisting, and the last sighting is taken as the sale date. A car back within 14 days continues its episode; later it counts as a relisting.
  - *observations*: one row per change of price, all-in, mileage, source or pending state.
  - *runs* and *searches*: per-run counts, and each search's first success.
- Days listed start at the source's own listing date where given (CarMax, Edmunds), else at the first sighting.
  - An episode is *censored* when the car was probably already listed when first seen, so its days listed are a floor (shown "≥"). That means first seen in a baseline run (the inventory's first, or returned only by a search on its first run), or in a run that first saw 10+ VINs. Normal runs see 1–7 new VINs; each search addition showed up as a burst of 11–384.
  - The first sync backfilled from the inventory's own price history.
- Exported every run to `Download/car-watch/listings-history.csv`, one row per episode with the vehicle's specs. Also `Download/car-watch/analysis.md` (`watch/analyze.ts`; `env -u BUN_BINARY_PATH bun watch/analyze.ts` prints it). The analysis covers:
  - Green Siennas listed and sold, with days to sell.
  - Sales of cars that met the criteria, and how many sold after a price cut.
  - A linear model of 2021+ Sienna asking prices: per 10k miles, model year, grade, AWD, green, Toyota CPO, confirmed accident-free.
  - The current matches priced furthest below that model.
- **The price model, revised after the audit:**
  - One row per VIN.
  - The price is with fees (stated or estimated) and without shipping.
  - Seller groups are controlled for: CarMax asks about $2,000 more than cars.com dealers for the same car, and that had made "accident-free" look like a −$549 effect.
  - Errors are robust (HC3).
  - Green and blue premiums come from an AWD-only fit.
  - The first, unadjusted model's "green +$495" was not significant with robust errors, and AWD-only estimates ranged from +$291 to +$1,805 depending on the sample. The report now prints the adjusted figure each run.
- **National market** (from 2026-12-08, `watch/market.ts`):
  - **Daily counts:** cars.com's filter panel states national counts of used 2021+ Siennas per colour, grade, drivetrain, CPO programme, deal rating and feature. It's read once a day for all used cars, AWD, and AWD ≤100k mi ≤$55k (`market_counts`).
  - **First day:** 3,421 used 2021+ Siennas: white 917, gray 752, black 688, silver 467, blue 262, red 169, green 71, brown 18, gold 8, beige 7; 1,388 AWD; 443 Toyota Certified.
  - **Weekly shade census:** every card of every colour is read once a week for its exact paint (`market_shades`). Of 238 blue cards, 195 named Blueprint; the rest said only "Blue" or nothing, plus two dealer errors. Of 71 green, 62 named Cypress.
  - Both appear in `analysis.md` under "National market".

**Paints and equipment (from 2026-12-08):**
- `watch/sienna-reference.json` holds every grade, its standard equipment, packages and MSRP by model year 2021–2027, and every paint with its code and the grades it was offered on per year.
  - Compiled from Toyota's dealer source books (2021–2025), press releases and price lists; 2026–27 is partly from listings.
  - `SIENNA-FEATURES.md` is generated from it (`env -u BUN_BINARY_PATH bun watch/reference.ts --doc`).
- **Greens and blues:**
  - **Cypress (6X5) is the only green**, 2021–2026, dropped for 2027. It was never offered on the XSE or the 25th Anniversary, and the Woodland got it only from 2025.
  - **Blueprint (8X8) is the only blue**, 2021–2027, never on the Woodland through 2025.
- **Other paints:**
  - Whites: code 040 was renamed Super White → White → Ice Cap, and Blizzard Pearl (2021) became Wind Chill Pearl.
  - Grays: Cement (1H5) is a gray, not a green.
- `watch/paints.ts` maps listing text to Toyota's paint (one per code, matched by name or code; a bare "Pearl" by its generic colour).
- **Per VIN:**
  - **From the VIN itself:** position 4 marks the LE/XLE/XSE Plus package through 2025.
  - **JD Power's free VIN lookup** (`watch/builds.ts`, plain HTTP, 40 VINs a run, cached in `watch/build-cache.json`):
    - It gives a build record: paint and interior codes, seat count, packages, accessories and the as-built MSRP.
    - Coverage is partial. Some VINs return their full build; others only the base style.
    - It fills a missing paint (never overriding a listing's own Toyota paint name), interior and seat count.
  - **Toyota's own window-sticker viewer** (guest.dealer.toyota.com) loads in the phone's Chrome but returned no vehicle data for the tested VINs.
- Discord cards and the inventory page show an equipment line (original MSRP from Toyota's price list, the VIN's Plus package, the build record), and the page lists the grade's standard equipment. The history DB keeps `msrp_new`, `msrp_build`, `packages` and `seats`.
- "Sold" can't be told apart from a dealer pulling the car (wholesale, auction, a different site).
- **Actual sale prices aren't available by VIN** (researched 2026-12-09), so a sold car's price is its last asking price.
  - Michigan title records ($15 per VIN) need a permissible use under the federal DPPA (18 USC 2721), which price tracking isn't, and the sale price on the dealer's RD-108 isn't a public record.
  - Carfax, AutoCheck and VinAudit history reports carry title, odometer and listing events, not sale prices.
  - Paid listing-history feeds (VinAudit Market Listings "dropped", MarketCheck, whose free tier is evaluation-only) give the same last-ask-and-removal data the watcher already records.
  - Wholesale and auction prices are dealer-only (Manheim) or cover salvage lots only (Copart/IAA via stat.vin, bidfax).

**Live site (from 2026-12-10):** https://carizard.win/ is the inventory page, and https://carizard.win/analysis.html the sales-history report.
- After every successful hourly run, `watch/publish.sh` replaces the two assets of the `site` release and starts `.github/workflows/pages.yml`. The workflow downloads them, renders analysis.md with `marked`, and deploys to GitHub Pages.
- The data never enters git history, and nothing is force-pushed.
- A run started by hand with arguments doesn't publish unless `PUBLISH=1`.
- Custom domain: carizard.win (apex records to GitHub Pages), set in the repository's Pages settings.

**Setup on another machine:** Termux (or Linux) with bun, Chromium, curl, jq and an authenticated `gh`. Files not in git:
- `watch/discord-webhook.url` (or `DISCORD_WEBHOOK_URL`): the Discord webhook.
- `watch/firecrawl-api.key` (or `FIRECRAWL_API_KEY`): Firecrawl, for cars.com detail pages.
- `watch/site-keys.json` (or `AUTOTEMPEST_SECRET` / `DRIVEWAY_KEY`): request constants from AutoTempest's and Driveway's own web bundles, `{"autotempest": "…", "driveway": "…"}`. Without them those two sources are skipped.
- CarMax, Edmunds and CarGurus colours use a LAN phone's Chrome over adb (`WATCH_PHONE_SERIAL`) and puppeteer-core from a local path in `watch/sources.ts`.
- `WATCH_CURATED_DOC`: an optional private shortlist whose VINs the report marks 📄.

**Not tracked in git:** the inventory and page (`watch/inventory.json`, `watch/inventory.html`), the log (`watch/watch.log`), the sales history (`watch/history.db`), the caches (`history-flags.json`, `colour-cache.json`, `build-cache.json`, `zip-cache.json`, `vin-cache.json`), and the keys above. The parser fixtures in `watch/fixtures/` are tracked, as trimmed copies of real pages from 2026-12-08; `bun test watch/` fails when a site's page changes.

**Run by hand:** `watch/run-watch.sh` (or add `--no-notify`, `--only=carscom|carvana|extra`, `--discord-now`, `--edmunds`, `--history-flags`, `--market`). `--page-only` rebuilds the page from the saved inventory without searching.

**Crash notice:** a run that exits non-zero posts one short notice to the Discord webhook per streak of failures, with the first error line, and one when runs recover (`watch/run-watch.sh`, marker `watch/.crashed`). The watcher's own health alerts can't see a crash before it starts: on 2026-12-08 the 19:07 run loaded a file mid-edit and died on a syntax error unreported.

**Limits:**
- Seating for Highlander, Grand Highlander and Ascent listings without a "7-Passenger" label shows as "check seating".
- Carvana's "Gray" Toyotas are kept but flagged, since Carvana doesn't name the shade.
- A failed search leaves its listings as they were instead of counting them as missing.
- Narrowing a search's filters makes the cars it no longer covers look sold, unless the change is declared (Carvana colours via `dropped`). Nothing else is detected automatically.
- A sold car is announced up to about 3 hours late, the price of not reporting scrape gaps as sales. A car that was also on Edmunds waits for 3 Edmunds runs, about 9 hours.
- CarMax distances are from its Kentwood store, and every other CarMax store counts as a transfer, including those near Detroit. Their fee to Kentwood is added even though the car could be picked up there.
- A cars.com history flag of "no" can mean the report says so or the report is missing.
- Edmunds' dealer names aren't parsed (cards give "Dealer (City, ST)"), so Edmunds CPO credit relies on its own "Certified Pre-Owned: Yes".
- On this phone a full run takes 10–20 minutes because each page load takes 1–2 minutes.

**Moved 2026-12-10** from a private repository (`git/highlander/watch`, history not carried over: it also held unrelated private documents). Cron runs `watch/run-watch.sh` from here.

**AutoTempest:** from 2026-12-09 ~16:00 Cloudflare challenged Bun's fetch (403 "Just a moment…"); curl passes, so the feed goes through curl, like JD Power (`curlGet` in `watch/builds.ts`). Fixed 2026-12-10.

**Open questions and next steps (2026-12-10):**
- New-car listings may include conditional manufacturer incentives, and dealer add-ons at signing aren't visible. Get an out-the-door quote before comparing.
- The year and mileage terms of the value score are fixed numbers from the 2026-12-09 refit. They need refreshing when 2027s are listed in numbers (TODO in `RESALE_BY_MODEL_YEAR`).
- The grade credit is the market's price for the extra equipment. If the buyer values a Limited's leather and features less than the market does, lower TRIM_CREDIT. It needs refreshing with the resale table (TODO in `TRIM_CREDIT`). Leather on an XSE (Premium Package) gets no separate credit.
- The $8,000 not-blue/green repaint charge is far above the market's colour premium (green +$1,060 overall, n.s. for AWD; blue none); it's kept as the buyer's preference unless they say otherwise.
- JD Power builds fill slowly (40/run; partial coverage). Toyota's window-sticker viewer returned no data; a per-VIN option source with full coverage is still missing.
- Not done: Edmunds nationwide green search; history `misses` counts start fresh (flags written before 2026-12-08 still have single-miss falses until the next passes).

## 2027 Sienna alert and toyota.com tracker (added 2026-12-14)

`watch/toyota-2027.ts`, run every 10 minutes by cron through `watch/run-toyota-2027.sh` (log: `watch/toyota-2027.log`).

- **Source:** toyota.com's dealer inventory API, which lists every Toyota dealer's stock, including cars still in build or in transit, with MSRP, advertised price, paint, accessories and a pre-sold flag.
  - The API answers only with an `x-aws-waf-token` header that the page's own `AwsWafIntegration` script issues, so the query runs inside a toyota.com tab on the LAN phone's Chrome (`openPhoneChrome().evaluate`).
- **Tracked:** every 2027 Sienna within 150 mi of Grand Rapids (49506) or DTW (48242).
  - Each car keeps first/last seen, its price history and when it went pre-sold.
  - It is **gone** after 3 runs in a row without it. Gone means sold and delivered, or moved to a dealer outside the area; toyota.com doesn't say which.
  - State: `watch/toyota-2027.json`. Full table after every run: `watch/toyota-2027.md` and `.csv`. All three are gitignored.
- **Alert:** the first time a wanted car is listed and not pre-sold, it sends an urgent Termux notification (opens the dealer's page) and a Discord post that pings the buyer.
  - Wanted: an XSE or Woodland Edition in Cement (01H5), Blueprint (08X8) or Storm Cloud (01L6), within 80 mi of either point.
  - A wanted car that was pre-sold alerts if the pre-sale falls through.
  - The first run only records a baseline. It was seeded with a dump from 11:44 local time on 2026-12-14. Seven wanted cars were already listed then (five available, two pre-sold).
  - The Discord ping needs the buyer's numeric user id in `watch/discord-mention.id` (gitignored) or `WATCH_DISCORD_MENTION`. Without it the post names @tribixbite as plain text, which doesn't ping.
  - Three failed runs in a row post one notice to Discord, and one more when runs work again.
- Woodland Edition 2027 paints are Cement, Ice Cap and Midnight Black only, so a blue Woodland can't appear; the blue alerts can only be XSEs.
