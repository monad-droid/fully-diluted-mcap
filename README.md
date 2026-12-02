# True FDV for TradingView

Chrome extension (Manifest V3) that adds a floating panel to TradingView charts showing **Market Cap**
and **Fully Diluted Valuation** for the charted symbol. US stocks come from SEC EDGAR XBRL; crypto comes from CoinGecko.

## Install

1. `chrome://extensions` → enable Developer mode → **Load unpacked** → select this folder.
2. Click the extension icon and enter an email. SEC requires a contact in the User-Agent; without it, stock lookups are refused.
3. Open any `tradingview.com/chart/` page.

## Definitions

### Stocks
- **Market cap** = cover-page shares outstanding, summed across all common classes (A + B + C + …), × live chart price.
- **FDV** = basic shares + options + unvested RSUs/PSUs/RSAs + warrants + convertible notes (if-converted) + convertible preferred (if-converted) + other tagged issuable shares (earnouts), × live price.
  - **Options and warrants use the treasury stock method by default**: incremental shares = n × (1 − strike / price), and 0 when out of the money. It is recomputed on every price tick. The popup has a **Gross** toggle that counts every option and warrant.
  - Options use the tagged *weighted-average* exercise price, not per-tranche strikes, so the result is an approximation of true TSM.
  - Warrants use the per-series strike when tagged per series. With no strike tagged they are counted gross, and the panel says so.
  - RSUs have no strike, so TSM counts them in full. ASC 260's deduction of unrecognized compensation cost is **not** applied, which slightly overstates RSU dilution.
  - Optional (default off): shares still available for grant (plan reserve).
- Diluted weighted-average EPS shares are never used.

### Crypto
- **MC** = circulating supply × price. **FDV** = max supply × price, or total supply × price labelled "uncapped" when there is no max.
- For non-USD quotes (`ETHBTC`, `SOLEUR`), CoinGecko's USD price is used and the panel notes it.
- Note: CoinGecko's own `fully_diluted_valuation` uses *total* supply, so for BTC this panel's FDV reads about 4% higher than CoinGecko's.

## Panel

Four layouts, picked in the popup:
- **One line, top-right** (default): `MC 230.6M · FDV* 908.8M · 3.94x · 25.4% circ`, about 20 px tall.
- **Box, top-right**
- **Box, bottom-right**
- **One line, bottom** (centered)

Placement rules:
- All four dock to the *main price pane*, so bottom layouts sit above indicator panes (RSI, etc.) rather than on top of them.
- Top layouts sit at a fixed spot: right-aligned to the price scale, one legend row down, under TradingView's top-right chart buttons. They overlay whatever is there and never move to dodge the legend, because dodging made the panel jump while the page loaded.
- The panel stays hidden until its numbers are ready and the price scale has stopped resizing, so it appears once, in its final spot.
- Bottom layouts anchor by their bottom edge so the breakdown opens upward.

Controls: click for the breakdown, drag to move, double-click to re-dock. Changing the layout also re-docks. A ⚠ appears when something needs attention; hover it for the reason.

The Mkt cap row is always present. When no share count is available it shows "—" and the reason.

## Dollar volume

`Vol` (today) and `30D` (average) come from TradingView's symbol details panel. Its figures are in *units* (shares or coins), so the extension multiplies them by the price used for MC/FDV.
- The panel must be open and showing the charted ticker; otherwise the volume fields are left off.
- `30D` = TradingView's 30-day average *unit* volume × today's price. That approximates average dollar volume; an exact figure would need each day's own price.
- Volume is for that listing or exchange only (e.g. Coinbase BTC/USD), not all markets combined.
- Shown to 3 significant digits, matching TradingView's own rounding.

**Turnover** (in the breakdown only) = unit volume ÷ supply. Supply is basic shares across all classes for stocks, or circulating supply for crypto. Price cancels out, so the 30D figure is exact.
- It's computed from data already loaded, with no extra network requests.
- For multi-class stocks it compares one class's volume against all classes, so it understates. For crypto it compares one exchange's volume against total supply, so it also understates.
- There is no float-based turnover: no free-float source was found.
- Some symbols (e.g. fresh IPOs like ANT) have no volume fields in TradingView's panel; the rows are then omitted.

## How symbol and price are detected

`document.title`, observed on 2026-11-30, is `AAPL 354.00 ▼ −1.27%` (U+2212 minus, comma thousands), and briefly just `AAPL` before the first price arrives. A MutationObserver on `<title>` handles updates:
- symbol change → new lookup;
- price change → recompute only, with no network call (verified: 0 lookups across 8 s of ticks).

Fallbacks:
- `?symbol=` URL param. This is only trusted when its ticker matches the title, because TradingView does **not** update the URL when you switch symbols in-app (observed).
- The `#header-toolbar-symbol-search` button.
- The legend's `C<price>` value.

All selectors live in `SELECTORS` in `content.js`.

## Routing

1. Ticker normalized (`BRK.B` → `BRK-B`) and looked up in SEC `company_tickers.json` (cached 24 h). Charts on known crypto venues (BINANCE, COINBASE, …) skip this step.
2. Otherwise crypto: quote/perp suffixes stripped (`BTCUSDT.P` → `BTC`), then resolved via CoinGecko search. The exact-symbol match with the best market-cap rank wins, and the panel says when other coins share the symbol.

## Why the SEC pipeline parses filings instead of using `companyfacts`

`data.sec.gov/api/xbrl/companyfacts` **drops every dimensional fact**. Verified on 2026-11-30:
- Alphabet, Berkshire and Strategy have no current per-class cover-page share counts there.
- Berkshire's latest `dei:EntityCommonStockSharesOutstanding` in companyfacts is from 2011.
- Apple's latest RSU fact there is from 2014. The current one is tagged by `AwardTypeAxis`.

So the extension reads the latest 10-Q/10-K (plus the latest 10-K, for annual-only disclosures) from `submissions`, then downloads the filing's XBRL instance (`*_htm.xml`) and parses contexts and dimensions itself (`lib/xbrl.js`). Rules:
- Facts dated at the filing's period end win. Facts dated *before* the period end are treated as history and rejected; this is what removed a stale 2021 warrant count from Lucid's 2025 10-K.
- A dimensionless total is used if present. Otherwise the picker sums along an axis, recursing through nested axes (e.g. convertible notes tagged `DebtInstrumentAxis × StatementClassOfStockAxis`).
- Range, scenario and subsequent-event axes are skipped.

SEC requests are serialized at ≥150 ms apart (under SEC's 10 req/s). A stock lookup is at most 5 requests, and parsed results are cached for 12 h.

User-Agent: the extension installs a `declarativeNetRequest` dynamic rule (`sec.gov`, `xmlhttprequest` + `other`) on save and on startup, and also sets the header on `fetch`. A 403 shows "SEC blocked request: set your email in settings".

## Fallbacks (market cap in all cases where a share count exists)

- **SEC filer with no usable 10-K/10-Q** (new IPO, failed instance download, untagged count): the share count comes from SEC companyfacts, using the latest `dei` cover count or the `us-gaap` balance-sheet total, with its date shown. FDV shows "—" in this mode instead of silently equalling MC.
- **No SEC share count at all** (fresh IPOs such as NASDAQ:ANT before their first 10-Q; non-SEC listings such as XETR:BMW): market cap is read from TradingView's own **Key stats** panel in the right sidebar, marked "TV". FDV shows "—".
  - This only works while that panel is open and shows the charted ticker. Otherwise the box tells you to open it.
  - TradingView rounds the figure to 3 digits, quotes it in the listing's currency, and doesn't disclose its share-count methodology.
  - Non-SEC listings are never routed to CoinGecko, where an unrelated token could share the ticker.
- **Cross-check:** when SEC data is used and the Key stats panel is open, the breakdown also shows TradingView's figure. A ⚠ appears if the two differ by more than 5%, which usually means a share-class or ADR problem.
- **No email set:** stocks show "—" and ask for the email; crypto still works.
- **Non-US listings of SEC filers** (e.g. TSX:SHOP): the value is labelled "local ccy" because the chart price is not in USD. London quotes are in pence, so values there are 100× in GBP terms.

## Known limitations (read before trusting a number)

- **ADRs:** SEC share counts for foreign filers are usually *ordinary* shares, not ADSs. If one ADS ≠ one ordinary share, shares × ADR price is off by that ratio. It is not corrected.

- **Non-1:1 share classes**: summing raw class counts is wrong when classes have different economics. Only Berkshire (1 A = 1,500 B) is in `CLASS_RATIOS` in `lib/sec.js`; other such companies would be misstated.
- **Convertible preferred**, and convertible notes when the direct tag is missing, come from the anti-dilutive securities table. That table lists only securities *excluded* from diluted EPS, so it is a floor.
- **Stale components**: options, warrants and convertibles are often disclosed only in the 10-K, so they can be up to ~11 months old. Every line shows its as-of date and links to its filing.
- **Earnouts / "issuable"** are company-specific tags matched by name pattern. Treat them as a lead, not a fact.
- **Non-US listings** of a US-filer's ticker (e.g. a London line) get a warning; the share count is for the US filer.
- Foreign private issuers (20-F/40-F) are attempted but untested.

## Tests

```bash
npm test
```

```bash
node test/live_sec.mjs MSTR:80 GOOGL:295
```

`npm test` runs the offline unit tests. The second command is a live EDGAR check (needs network) and prints both the TSM and gross breakdowns.
