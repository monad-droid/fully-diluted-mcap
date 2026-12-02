// Content script for tradingview.com chart pages. Loaded after lib/parse.js (classic scripts).
(() => {
  if (window.__trueFdvLoaded) return;
  window.__trueFdvLoaded = true;

  const { parseTitle, parseSymbolParam, CRYPTO_EXCHANGES } = globalThis.TrueFDVParse;

  // All DOM selectors live here: TradingView changes markup, update only this object.
  // Verified 2026-11-30 on /chart/: the symbol button holds the bare ticker; the legend's
  // close value is "C354.00" in a valueItem. Hashed class suffixes change, hence [class*=].
  const SELECTORS = {
    symbolButton: '#header-toolbar-symbol-search',
    legendValueItem: '[class*="valuesWrapper"] [class*="valueItem"]',
    // Main-series legend: "Apple Inc · 1D · NASDAQ" / "Bitcoin / U.S. Dollar · 1D · Coinbase".
    legendExchange: '[class*="titlesWrapper"] [class*="exchangeTitle"]',
    // Main chart pane; the panel is anchored to its top-right corner (left of the price scale).
    mainPane: '.chart-gui-wrapper',
    // Right-sidebar symbol details ("Key stats"). Only present when that panel is open.
    detailWidget: '.widgetbar-widget-detail',
    detailItem: '[class*="item-"]',
    detailItemTitle: '[class*="title-"]',
  };

  const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'NYSEARCA', 'ARCA', 'BATS', 'CBOE', 'CBOEBZX', 'OTC', 'NYSEAMERICAN', 'NYSEMKT', 'IEX']);

  const state = {
    settings: { debug: false, method: 'tsm', includeReserve: false, email: '', layout: 'line-tr' },
    ticker: null,
    exchange: null,
    price: null,
    data: null,
    error: null,
    loading: false,
    reqId: 0,
    open: false,
  };
  let calc = null; // lib/calc.js, loaded via dynamic import

  const log = (...a) => state.settings.debug && console.log('[TrueFDV]', ...a);

  // ---- detection ---------------------------------------------------------------------------
  function readLegendPrice() {
    for (const el of document.querySelectorAll(SELECTORS.legendValueItem)) {
      const m = /^C\s*([0-9][0-9,]*(?:\.[0-9]+)?)$/.exec(el.textContent.trim());
      if (m) return Number(m[1].replace(/,/g, ''));
    }
    return null;
  }

  /**
   * TradingView's own market cap from the right-sidebar "Key stats" (e.g. "1.42 T"), read off the
   * page the user is viewing. Used only when the details panel is showing the charted ticker.
   * TradingView rounds it to 3 significant figures and quotes it in the listing's currency.
   */
  const readTvMarketCap = (ticker) => readTvStat(ticker, /^market cap/i);

  /** One "Key stats"/header stat from TradingView's details panel, by exact title pattern. */
  function readTvStat(ticker, titleRe) {
    const w = document.querySelector(SELECTORS.detailWidget);
    if (!w || !ticker) return null;
    const leaves = [...w.querySelectorAll('*')].filter((e) => !e.children.length);
    if (!leaves.some((e) => e.textContent.trim().toUpperCase() === ticker)) return null; // other symbol
    for (const item of w.querySelectorAll(SELECTORS.detailItem)) {
      const title = item.querySelector(SELECTORS.detailItemTitle);
      if (!title || !titleRe.test(title.textContent.trim())) continue;
      const raw = item.textContent.slice(title.textContent.length).replace(/[\u202A-\u202E\s]/g, '');
      const m = /^([0-9][0-9,]*(?:\.[0-9]+)?)([KMBT])?/i.exec(raw);
      if (!m) return null;
      const mult = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(m[2] || '').toUpperCase()] || 1;
      return { val: Number(m[1].replace(/,/g, '')) * mult, text: raw };
    }
    return null;
  }

  function detect() {
    const t = parseTitle(document.title);
    const fromUrl = parseSymbolParam(location.href);
    const fromBtn = document.querySelector(SELECTORS.symbolButton)?.textContent.trim().toUpperCase() || null;

    const ticker = t?.ticker || fromUrl?.ticker || fromBtn || null;
    let price = t?.price ?? null;
    let priceSrc = 'title';
    if (price == null && ticker) {
      price = readLegendPrice();
      priceSrc = 'legend';
    }
    // The URL's exchange is only trusted when its ticker matches what is on the chart.
    const legendEx = document.querySelector(SELECTORS.legendExchange)?.textContent.trim().toUpperCase().replace(/[\s.]+/g, '') || null;
    const exchange = fromUrl && fromUrl.ticker === ticker ? fromUrl.exchange : legendEx;
    return { ticker, exchange, price, src: t ? 'title' : fromUrl ? 'url' : fromBtn ? 'dom' : 'none', priceSrc };
  }

  function onChange() {
    const d = detect();
    log('parsed', { title: document.title, ...d });
    if (!d.ticker) return;
    if (d.ticker !== state.ticker) {
      state.ticker = d.ticker;
      state.exchange = d.exchange;
      state.price = d.price;
      state.data = null;
      state.error = null;
      request();
    } else {
      if (d.exchange && d.exchange !== state.exchange) {
        // Legend can lag the title on an in-app switch; re-route once the real exchange shows.
        const hadExchange = state.exchange;
        state.exchange = d.exchange;
        if (hadExchange) {
          state.data = null;
          request();
        }
      }
      if (d.price != null && d.price !== state.price) state.price = d.price; // recompute only
    }
    render();
  }

  function request() {
    const id = ++state.reqId;
    state.loading = true;
    chrome.runtime.sendMessage({ type: 'lookup', ticker: state.ticker, exchange: state.exchange }, (res) => {
      if (id !== state.reqId) return; // symbol changed meanwhile
      state.loading = false;
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (!res?.ok) state.error = res?.error || 'Unknown error';
      else state.data = res.data;
      log('data', state.data || state.error);
      render();
    });
  }

  // ---- panel ---------------------------------------------------------------------------------
  // Compact box pinned to the top-right of the chart, next to the price scale. Click toggles the
  // breakdown; drag moves it (position kept as an offset from the right edge).
  const host = document.createElement('div');
  host.id = 'true-fdv-host';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host { all: initial; }
    .p { position: fixed; z-index: 2147483000; min-width: 168px; max-width: 260px; padding: 3px 6px; box-sizing: border-box;
         font: 11px/1.45 -apple-system, BlinkMacSystemFont, "Trebuchet MS", Roboto, sans-serif;
         background: rgba(42,46,57,.82); color: #b2b5be; border-radius: 3px; cursor: pointer; user-select: none; }
    .g { display: grid; grid-template-columns: auto auto; column-gap: 10px; }
    .g > :nth-child(odd) { text-align: right; }
    .g > :nth-child(even) { text-align: left; color: #d1d4dc; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .ok { color: #089981 !important; } .mid { color: #f7a600 !important; } .hot { color: #f23645 !important; }
    .m { color: #787b86; } .e { color: #f23645; } .wi { color: #f7a600; margin-left: 3px; }
    .d { display: none; margin-top: 3px; padding-top: 3px; border-top: 1px solid #434651; font-size: 10px; }
    .open .d { display: block; }
    .line { max-width: none; min-width: 0; padding: 2px 6px; }
    .line .s { white-space: nowrap; } .line .s .k { color: #787b86; } .line .s .v { color: #d1d4dc; font-variant-numeric: tabular-nums; }
    .line .s .sep { color: #50535e; margin: 0 5px; }
    .line .d { min-width: 240px; }
    .d .g { column-gap: 6px; } .d .g > :nth-child(odd) { text-align: left; } .d .g > :nth-child(even) { text-align: right; }
    .d a { color: #2962ff; } .w { color: #f7a600; margin-top: 2px; }
  </style><div class="p"><div class="s"></div><div class="d"></div></div>`;
  const panel = root.querySelector('.p');
  const summary = root.querySelector('.s');
  const detail = root.querySelector('.d');

  const POS_KEY = 'trueFdvPos3'; // bumped: ignore positions dragged in earlier versions
  let pos = (() => {
    try {
      return JSON.parse(localStorage.getItem(POS_KEY)) || null;
    } catch {
      return null;
    }
  })();
  // Auto mode: hug the main pane's top-right corner. Once dragged, the user's spot is kept.
  const rectOf = (sel) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r && r.width && r.height ? r : null;
  };

  // Fixed offsets from the main pane only. Nothing here depends on the legend or on the panel's own
  // width, so the panel cannot jump while TradingView fills in the legend or prices change.
  let shown = false;
  let lastPaneRight = null;
  let paneStableSince = 0;
  // Until first shown, check often so the wait for a settled price scale stays short.
  const startupTimer = setInterval(() => {
    place();
    if (shown) clearInterval(startupTimer);
  }, 200);
  const TOP_OFFSET = 32; // one legend row below the pane top, right under TradingView's corner buttons
  const EDGE = 8;

  function place() {
    const layout = state.settings.layout || 'line-tr';
    panel.classList.toggle('line', layout.startsWith('line'));
    panel.style.left = panel.style.bottom = panel.style.transform = '';
    if (pos) {
      panel.style.visibility = 'visible';
      panel.style.right = pos.r + 'px';
      panel.style.top = pos.t + 'px';
      return;
    }
    const pane = rectOf(SELECTORS.mainPane);
    // Stay hidden until the chart pane exists and the first result is in (by then TradingView has
    // sized its price scale), so the panel appears once, in its final spot.
    const ready = pane && state.ticker && !state.loading && (state.data || state.error) && state.price != null;
    if (pane && pane.right !== lastPaneRight) {
      lastPaneRight = pane.right;
      paneStableSince = Date.now();
    }
    if (ready && Date.now() - paneStableSince >= 800) shown = true;
    panel.style.visibility = shown ? 'visible' : 'hidden';
    if (!pane) return;
    if (layout === 'line-b') {
      panel.style.right = '';
      panel.style.left = Math.round((pane.left + pane.right) / 2) + 'px';
      panel.style.transform = 'translateX(-50%)';
    } else {
      panel.style.right = Math.max(0, Math.round(innerWidth - pane.right + EDGE)) + 'px';
    }
    if (layout === 'line-b' || layout === 'box-br') {
      // Anchored by the bottom edge so the breakdown opens upward, staying on the chart.
      panel.style.top = '';
      panel.style.bottom = Math.max(0, Math.round(innerHeight - pane.bottom + EDGE)) + 'px';
    } else {
      panel.style.top = Math.round(pane.top + TOP_OFFSET) + 'px';
    }
  }

  place();
  window.addEventListener('resize', place);
  panel.addEventListener('dblclick', () => {
    pos = null;
    try {
      localStorage.removeItem(POS_KEY);
    } catch {}
    place();
  });
  const savePos = () => {
    try {
      pos = { r: parseInt(panel.style.right), t: parseInt(panel.style.top) };
      localStorage.setItem(POS_KEY, JSON.stringify(pos));
    } catch {}
  };
  panel.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a')) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const rect = panel.getBoundingClientRect();
    const r0 = innerWidth - rect.right;
    const t0 = rect.top;
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      panel.style.bottom = panel.style.left = panel.style.transform = '';
      panel.style.right = Math.max(0, Math.min(innerWidth - 60, r0 - dx)) + 'px';
      panel.style.top = Math.max(0, Math.min(innerHeight - 20, t0 + dy)) + 'px';
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) savePos();
      else {
        state.open = !state.open;
        panel.classList.toggle('open', state.open);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  // "1.194T USD" style, matching TradingView's own figures.
  const usd = (n, digits = 4) => {
    if (n == null || !Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    const [d, u] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : [1e3, 'K'];
    return (n / d).toPrecision(digits) + u + ' USD';
  };
  /**
   * Dollar volume from TradingView's details panel. TradingView reports volume in units (shares /
   * coins); dollars = units x price used. The 30D figure is TradingView's average *unit* volume
   * times today's price, an approximation of average dollar volume (exact would need each day's price).
   * Returns null when the panel is closed or shows another symbol.
   */
  function volumeRows(price) {
    if (!(price > 0)) return null;
    const vol = readTvStat(state.ticker, /^volume$/i);
    const avg = readTvStat(state.ticker, /^avg\.? volume \(30d\)$/i);
    if (!vol && !avg) return null;
    // 3 significant digits: TradingView's unit volume is itself rounded to 3 (e.g. "6.80 B").
    const usd3 = (n) => usd(n, 3);
    const ccy = (n) => (state.exchange && !US_EXCHANGES.has(state.exchange) && state.data?.kind !== 'crypto' ? usd3(n).replace(' USD', ' (local ccy)') : usd3(n));
    const tip = esc(`TradingView volume (units) x price ${price}. 30D = avg units x current price (approx.).`);
    return {
      summary: [
        ['Vol (today)', vol ? `<span title="${tip}">${ccy(vol.val * price)}</span>` : '—', 'Vol'],
        ['Avg vol 30D', avg ? `<span title="${tip}">${ccy(avg.val * price)}</span>` : '—', '30D'],
      ],
      detail: [
        ['Volume today (units)', esc(vol?.text ?? '—')],
        ['Avg volume 30D (units)', esc(avg?.text ?? '—')],
        ...turnoverRows(vol, avg),
      ],
    };
  }

  /** Turnover = unit volume / supply (price cancels out, so the 30D figure is exact). */
  function turnoverRows(vol, avg) {
    if (!(sumSupply > 0)) return [];
    const pct = (v) => {
      const x = (100 * v) / sumSupply;
      return x >= 10 ? x.toFixed(1) + '%' : x >= 0.1 ? x.toFixed(2) + '%' : x.toPrecision(2) + '%';
    };
    const tip = esc(`Volume / ${sumSupplyNote}. 30D = average daily turnover.`);
    return [
      [`<span title="${tip}">Turnover today</span>`, vol ? `<span title="${tip}">${pct(vol.val)}</span>` : '—'],
      [`<span title="${tip}">Turnover 30D (per day)</span>`, avg ? `<span title="${tip}">${pct(avg.val)}</span>` : '—'],
    ];
  }

  const ratioCls = (r, warnAt, hotAt) => (r == null ? '' : r >= hotAt ? 'hot' : r >= warnAt ? 'mid' : 'ok');
  // Summary rows: [label, valueHtml, shortLabel?, suffix?]. Box layouts render a label/value grid;
  // line layouts render "MC 230.6M · FDV 908.8M · 3.94x · 25.4% circ" (shortLabel '' = value only).
  let sumPrice = null; // price used by the current render, for dollar volume
  let sumSupply = null; // shares / circulating coins behind the market cap, for turnover
  let sumSupplyNote = '';
  let lastVol = null;
  function sum(rows) {
    lastVol = volumeRows(sumPrice);
    if (lastVol) rows = [...rows, ...lastVol.summary];
    if (!panel.classList.contains('line')) return grid(rows.map(([k, v]) => [k, v]));
    return rows
      .map(([k, v, short, suffix]) => {
        const lab = short ?? k;
        v = v.replace(/ USD\b/g, ''); // line is USD unless it says local ccy
        return `${lab ? `<span class="k">${lab}</span> ` : ''}<span class="v">${v}</span>${suffix ? ` <span class="k">${suffix}</span>` : ''}`;
      })
      .join('<span class="sep">·</span>');
  }
  const grid = (rows) => `<div class="g">${rows.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>`;
  const warnIcon = (w) => (w.length ? `<span class="wi" title="${esc(w.join('\n'))}">⚠</span>` : '');

  let lastCalcLog = '';
  function logCalc(o) {
    if (!state.settings.debug) return;
    const k = JSON.stringify(o);
    if (k !== lastCalcLog) console.log('[TrueFDV] calc', (lastCalcLog = k, o));
  }

  function render() {
    lastVol = null;
    renderBody();
    if (lastVol) detail.insertAdjacentHTML('beforeend', `<div style="margin-top:3px">${grid(lastVol.detail)}</div>`);
  }

  function renderBody() {
    if (!calc) return;
    queueMicrotask(place); // size changes with content; re-dock after this render
    panel.classList.toggle('open', state.open);
    panel.title = state.ticker ? `True FDV · ${state.ticker} (click: breakdown · drag: move · double-click: re-dock)` : 'True FDV';
    if (state.error) {
      const msg = /SEC blocked/.test(state.error) ? 'Set your email in the extension popup (SEC requires it)' : state.error;
      return renderNoSec(msg);
    }
    if (state.loading || !state.data) {
      summary.innerHTML = `<span class="m">${state.ticker ? 'Loading ' + esc(state.ticker) + '…' : 'True FDV'}</span>`;
      detail.innerHTML = '';
      return;
    }
    if (state.data.kind === 'crypto') renderCrypto(state.data);
    else renderStock(state.data);
    place();
  }

  const ccyLabel = () => (state.exchange && !US_EXCHANGES.has(state.exchange) ? 'local ccy' : 'USD');

  /** No SEC share count: fall back to TradingView's own figure from the Key stats panel. */
  function renderNoSec(reason) {
    sumPrice = state.price;
    const tv = readTvMarketCap(state.ticker);
    // Implied from TradingView's rounded market cap, so turnover here is approximate too.
    sumSupply = tv && state.price > 0 ? tv.val / state.price : null;
    sumSupplyNote = 'shares implied from TradingView market cap / price';
    const warns = [reason];
    if (tv) warns.push(`Market cap is TradingView's figure from its Key stats panel (rounded to 3 digits). FDV needs SEC filings.`);
    else warns.push("Open TradingView's symbol details panel (right sidebar) to show its market cap here.");
    summary.innerHTML = sum([
      ['Mkt cap', tv ? `${esc(tv.text)} ${ccyLabel()} <span class="m">TV</span>${warnIcon(warns)}` : `—${warnIcon(warns)}`, 'MC'],
      ['FDV', '—'],
    ]);
    detail.innerHTML = `<div class="w">${warns.map(esc).join('<br>')}</div>`;
  }

  function renderStock(d) {
    const { fmtShares, computeStock } = calc;
    if (d.unavailable) return renderNoSec(d.unavailable);
    const { method, includeReserve } = state.settings;
    const r = computeStock(d.components, { price: state.price, method, includeReserve });
    sumPrice = state.price;
    sumSupply = r.basic || null;
    sumSupplyNote = 'basic shares, all classes (volume is the charted class only)';
    logCalc({ ticker: state.ticker, priceUsed: state.price, priceSrc: 'chart', basicShares: r.basic,
      fdvShares: r.fdvShares, mc: r.mc, fdv: r.fdv, method });
    const tv = readTvMarketCap(state.ticker);
    const warns = [...r.warn];
    // Flag a big disagreement with TradingView (beyond its 3-digit rounding).
    if (tv && r.mc && Math.abs(r.mc / tv.val - 1) > 0.05)
      warns.push(`Market cap differs from TradingView's ${tv.text} by ${((r.mc / tv.val - 1) * 100).toFixed(1)}%. Check share classes / ADR ratio.`);
    if (state.price == null) warns.push('No live price detected yet.');
    if (state.exchange && !US_EXCHANGES.has(state.exchange) && !CRYPTO_EXCHANGES.has(state.exchange))
      warns.push(`Chart is on ${state.exchange}; SEC share counts are for the US listing.`);
    if (!d.components.outstanding) warns.push('Shares outstanding not found in the latest filing.');
    if (d.components.outstanding?.unitNote) warns.push(`Share classes converted to ${d.components.outstanding.unitNote} units.`);
    if (d.components.outstanding?.method === 'companyfacts')
      warns.push(`Share count from SEC companyfacts (${d.components.outstanding.form}, ${d.components.outstanding.asOf}); may exclude unlisted share classes.`);
    if (d.partial) warns.push(`FDV unavailable: ${d.partial}.`);
    // Chart price is in the listing's currency; only US venues are known to be USD.
    const local = state.exchange && !US_EXCHANGES.has(state.exchange);
    const money = (n) => (local ? usd(n).replace(' USD', ' (local ccy)') : usd(n));

    summary.innerHTML = sum([
      ['Mkt cap', money(r.mc), 'MC'],
      ['FDV', d.partial ? '—' : money(r.fdv)],
      [
        'FDV / MC',
        `<span class="${d.partial ? '' : ratioCls(r.ratio, 1.1, 1.5)}">${!d.partial && r.ratio ? r.ratio.toFixed(2) + 'x' : '—'}</span>${warnIcon(warns)}`,
        '',
      ],
    ]);
    const rows = r.lines.map((l) => {
      const s = l.src;
      const tip = s
        ? `${s.concepts?.join(', ')}${s.axis ? ' by ' + s.axis : ''} · ${s.asOf}${l.note ? ' · ' + l.note : ''}`
        : 'not tagged in latest 10-K/10-Q';
      const v = s
        ? `${fmtShares(l.shares)} <a href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(tip)}">${esc(s.form)}</a>`
        : `<span class="m" title="${esc(tip)}">—</span>`;
      return [`<span title="${esc(tip)}">${esc(l.label)}</span>`, v];
    });
    detail.innerHTML =
      `<div class="m">${esc(d.name || d.title)} · SEC · ${method === 'gross' ? 'options gross' : 'TSM'}${includeReserve ? ' · +reserve' : ''}</div>` +
      grid(d.partial ? rows.slice(0, 1) : [...rows, ['<b>Fully diluted</b>', `<b>${fmtShares(r.fdvShares)}</b>`]]) +
      (tv ? grid([['<span title="TradingView Key stats, for cross-checking">TradingView mkt cap</span>', esc(tv.text)]]) : '') +
      (warns.length ? `<div class="w">${warns.map(esc).join('<br>')}</div>` : '');
  }

  function renderCrypto(d) {
    const { fmtShares, computeCrypto } = calc;
    const m = d.market;
    const usdQuote = d.pair.usdLike;
    const price = usdQuote && state.price != null ? state.price : m.usdPrice;
    const priceSrc = usdQuote && state.price != null ? 'chart' : 'CoinGecko';
    const r = computeCrypto(m, price);
    sumPrice = price;
    sumSupply = m.circulating_supply || null;
    sumSupplyNote = 'circulating supply (volume is this exchange only)';
    logCalc({ ticker: state.ticker, priceUsed: price, priceSrc, chartPrice: state.price, coingeckoPrice: m.usdPrice,
      circulating: m.circulating_supply, total: m.total_supply, max: m.max_supply, mc: r.mc, fdv: r.fdv });
    const warns = [];
    if (!usdQuote) warns.push(`Chart quoted in ${d.pair.quote}; using CoinGecko USD price ($${m.usdPrice?.toLocaleString('en-US')}).`);
    if (d.coin.alternatives > 0 && !(d.coin.rank && d.coin.rank <= 100))
      warns.push(`${d.coin.alternatives} other coin(s) use the symbol ${d.pair.base}; picked the highest-ranked (${m.name}).`);
    if (!m.circulating_supply) warns.push('CoinGecko has no circulating supply for this coin.');
    if (!m.max_supply) warns.push('No max supply: FDV uses total supply (uncapped).');
    const pc = r.pctCirculating;
    const pcCls = pc == null ? '' : pc >= 80 ? 'ok' : pc >= 50 ? 'mid' : 'hot';

    summary.innerHTML = sum([
      ['Mkt cap', usd(r.mc), 'MC'],
      [m.max_supply ? 'FDV' : 'FDV*', usd(r.fdv)],
      ['FDV / MC', `<span class="${ratioCls(r.ratio, 1.25, 2)}">${r.ratio ? r.ratio.toFixed(2) + 'x' : '—'}</span>${warnIcon(warns)}`, ''],
      ['% circulating', `<span class="${pcCls}">${pc != null ? pc.toFixed(1) + '%' : '—'}</span>`, '', 'circ'],
    ]);
    detail.innerHTML =
      `<div class="m">${esc(m.name)} · CoinGecko${d.coin.rank ? ' #' + d.coin.rank : ''}</div>` +
      grid([
        ['Circulating', fmtShares(m.circulating_supply)],
        ['Total', fmtShares(m.total_supply)],
        ['Max', m.max_supply ? fmtShares(m.max_supply) : 'none'],
        ['Price used', `${price ?? '—'} (${priceSrc})`],
      ]) +
      (warns.length ? `<div class="w">${warns.map(esc).join('<br>')}</div>` : '');
  }

  // ---- boot ----------------------------------------------------------------------------------
  async function boot() {
    calc = await import(chrome.runtime.getURL('lib/calc.js'));
    state.settings = await chrome.storage.sync.get(state.settings);
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'sync') return;
      for (const k of Object.keys(ch)) state.settings[k] = ch[k].newValue;
      if (ch.layout) {
        // New layout: forget any dragged position so it docks where chosen.
        pos = null;
        try {
          localStorage.removeItem(POS_KEY);
        } catch {}
        place();
      }
      if (ch.email && state.error) request(); // email just set: retry
      render();
    });
    (document.body || document.documentElement).appendChild(host);

    const titleObs = new MutationObserver(onChange);
    const watchTitle = () => {
      const t = document.querySelector('head > title');
      if (t) titleObs.observe(t, { childList: true, characterData: true, subtree: true });
    };
    watchTitle();
    // <title> can be replaced wholesale; re-attach when head changes.
    new MutationObserver(watchTitle).observe(document.head, { childList: true });
    // SPA navigation can change ?symbol= without a title change; cheap poll as a safety net.
    setInterval(() => {
      onChange();
      place(); // side panels open/close without a window resize
    }, 1500);
    onChange();
    render();
  }
  boot();
})();
