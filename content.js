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
  };

  const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'NYSEARCA', 'ARCA', 'BATS', 'CBOE', 'OTC', 'NYSE ARCA', 'NYSEMKT']);

  const state = {
    settings: { debug: false, method: 'tsm', includeReserve: false, email: '' },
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
    const exchange = fromUrl && fromUrl.ticker === ticker ? fromUrl.exchange : null;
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
      if (d.exchange && !state.exchange) state.exchange = d.exchange;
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
  const host = document.createElement('div');
  host.id = 'true-fdv-host';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host { all: initial; }
    .p { position: fixed; z-index: 2147483000; width: 300px; font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: rgba(19,23,34,.96); color: #d1d4dc; border: 1px solid #2a2e39; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.4); }
    .h { display: flex; align-items: center; gap: 6px; padding: 6px 8px; cursor: move; border-bottom: 1px solid #2a2e39; user-select: none; }
    .h b { color: #fff; font-size: 12px; } .h .s { color: #787b86; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .h button { all: unset; cursor: pointer; color: #787b86; padding: 0 4px; } .h button:hover { color: #fff; }
    .b { padding: 8px; } .c .b { display: none; }
    .kv { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; }
    .kv .v { text-align: right; font-variant-numeric: tabular-nums; color: #fff; }
    .big .v { font-size: 14px; font-weight: 600; } .fdv .v { color: #f7a600; }
    .r { margin-top: 4px; color: #787b86; }
    .hot { color: #f23645 !important; }
    details { margin-top: 6px; } summary { cursor: pointer; color: #787b86; }
    table { width: 100%; table-layout: fixed; border-collapse: collapse; margin-top: 4px; font-size: 11px; }
    td { padding: 1px 0; vertical-align: top; } td.n { width: 64px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; padding-left: 6px; }
    .src { color: #5d606b; font-size: 10px; overflow-wrap: anywhere; } a { color: #2962ff; }
    .w { margin-top: 6px; color: #f7a600; font-size: 11px; } .e { color: #f23645; }
    .tag { display: inline-block; padding: 0 4px; border-radius: 3px; background: #2a2e39; color: #b2b5be; font-size: 10px; margin-left: 4px; }
  </style><div class="p"><div class="h"><b>True FDV</b><span class="s"></span><button class="x" title="Collapse">–</button></div><div class="b"></div></div>`;
  const panel = root.querySelector('.p');
  const sub = root.querySelector('.s');
  const body = root.querySelector('.b');

  // Position + collapsed state are per-viewer conveniences; failures are ignored.
  const pos = (() => { try { return JSON.parse(localStorage.getItem('trueFdvPos')) || null; } catch { return null; } })();
  panel.style.left = (pos?.x ?? 60) + 'px';
  panel.style.top = (pos?.y ?? 90) + 'px';
  if (pos?.c) panel.classList.add('c');
  const savePos = () => {
    try {
      localStorage.setItem('trueFdvPos', JSON.stringify({ x: panel.offsetLeft, y: panel.offsetTop, c: panel.classList.contains('c') }));
    } catch {}
  };
  root.querySelector('.x').addEventListener('click', (e) => {
    e.stopPropagation();
    panel.classList.toggle('c');
    savePos();
  });
  root.querySelector('.h').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const dx = e.clientX - panel.offsetLeft;
    const dy = e.clientY - panel.offsetTop;
    const move = (ev) => {
      panel.style.left = Math.max(0, Math.min(innerWidth - 60, ev.clientX - dx)) + 'px';
      panel.style.top = Math.max(0, Math.min(innerHeight - 30, ev.clientY - dy)) + 'px';
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); savePos(); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  });

  body.addEventListener('toggle', (e) => { if (e.target.tagName === 'DETAILS') state.open = e.target.open; }, true);

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const row = (k, v, cls = '') => `<div class="kv ${cls}"><span>${k}</span><span class="v">${v}</span></div>`;

  function render() {
    if (!calc) return;
    const { fmtUsd, fmtShares, computeStock, computeCrypto } = calc;
    sub.textContent = state.ticker ? `${state.exchange ? state.exchange + ':' : ''}${state.ticker}${state.price != null ? ' · ' + state.price.toLocaleString('en-US') : ''}` : 'no symbol';

    if (state.error) {
      const blocked = /SEC blocked/.test(state.error);
      body.innerHTML = `<div class="e">${esc(state.error)}</div>${blocked ? '<div class="r">Open the extension popup and enter an email. SEC requires a contact in the User-Agent.</div>' : ''}`;
      return;
    }
    if (state.loading || !state.data) {
      body.innerHTML = `<div class="r">Loading ${esc(state.ticker || '')}…</div>`;
      return;
    }
    const d = state.data;
    if (d.kind === 'crypto') return renderCrypto(d, computeCrypto, fmtUsd, fmtShares);
    renderStock(d, computeStock, fmtUsd, fmtShares);
  }

  function renderStock(d, computeStock, fmtUsd, fmtShares) {
    const { method, includeReserve } = state.settings;
    const r = computeStock(d.components, { price: state.price, method, includeReserve });
    const hot = r.ratio && r.ratio >= 1.1 ? 'hot' : '';
    const warns = [...r.warn];
    if (state.price == null) warns.push('No live price detected yet.');
    if (state.exchange && !US_EXCHANGES.has(state.exchange) && !CRYPTO_EXCHANGES.has(state.exchange))
      warns.push(`Chart is on ${state.exchange}; SEC share counts are for the US listing. Values may not match this instrument.`);
    if (!d.components.outstanding) warns.push('Shares outstanding not found in the latest filing.');
    if (d.components.outstanding?.unitNote)
      warns.push(`Classes converted to ${d.components.outstanding.unitNote} units (non 1:1 classes).`);

    const lines = r.lines
      .map((l) => {
        const s = l.src;
        const src = s
          ? `<div class="src">${esc(s.concepts?.[0]?.replace(/^.*:/, '').replace('ShareBasedCompensationArrangementByShareBasedPaymentAward', 'SBC…'))}${s.axis ? ' by ' + esc(s.axis) : ''} · ${esc(s.asOf)} · <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.form)}</a>${l.note ? ' · ' + esc(l.note) : ''}</div>`
          : '<div class="src">not tagged in latest 10-K/10-Q</div>';
        return `<tr><td>${esc(l.label)}${src}</td><td class="n">${s ? fmtShares(l.shares) : '—'}</td></tr>`;
      })
      .join('');

    body.innerHTML = `
      <div class="r" style="margin:0 0 4px">${esc(d.name || d.title)} <span class="tag">SEC</span><span class="tag">${method === 'gross' ? 'options gross' : 'TSM'}</span>${includeReserve ? '<span class="tag">+reserve</span>' : ''}</div>
      ${row('Market cap', fmtUsd(r.mc), 'big')}
      ${row('FDV', fmtUsd(r.fdv), 'big fdv')}
      ${row('FDV / MC', r.ratio ? `<span class="${hot}">${r.ratio.toFixed(3)}×</span>` : '—')}
      ${row('Shares basic → fully diluted', `${fmtShares(r.basic)} → ${fmtShares(r.fdvShares)}`)}
      <details ${state.open ? 'open' : ''}><summary>Breakdown</summary><table>${lines}</table>
        <div class="src" style="margin-top:4px">Filings: ${d.filings.map((f) => `${esc(f.form)} (${esc(f.reportDate)})`).join(', ')}</div></details>
      ${warns.length ? `<div class="w">${warns.map(esc).join('<br>')}</div>` : ''}`;
  }

  function renderCrypto(d, computeCrypto, fmtUsd, fmtShares) {
    const m = d.market;
    const usdQuote = d.pair.usdLike;
    const price = usdQuote && state.price != null ? state.price : m.usdPrice;
    const r = computeCrypto(m, price);
    const warns = [];
    if (!usdQuote) warns.push(`Chart quoted in ${d.pair.quote}; using CoinGecko USD price ($${m.usdPrice?.toLocaleString('en-US')}).`);
    if (d.coin.alternatives > 0) warns.push(`${d.coin.alternatives} other coin(s) use the symbol ${d.pair.base}; picked the highest-ranked.`);
    if (!m.circulating_supply) warns.push('CoinGecko has no circulating supply for this coin.');
    const hot = r.ratio && r.ratio >= 1.25 ? 'hot' : '';
    body.innerHTML = `
      <div class="r" style="margin:0 0 4px">${esc(m.name)} (${esc(m.symbol?.toUpperCase())}) <span class="tag">CoinGecko</span>${d.coin.rank ? `<span class="tag">#${d.coin.rank}</span>` : ''}</div>
      ${row('Market cap', fmtUsd(r.mc), 'big')}
      ${row(esc(r.fdvLabel), fmtUsd(r.fdv), 'big fdv')}
      ${row('FDV / MC', r.ratio ? `<span class="${hot}">${r.ratio.toFixed(3)}×</span>` : '—')}
      ${row('% circulating', r.pctCirculating != null ? r.pctCirculating.toFixed(1) + '%' : '—')}
      <details ${state.open ? 'open' : ''}><summary>Supply</summary><table>
        <tr><td>Circulating</td><td class="n">${fmtShares(m.circulating_supply)}</td></tr>
        <tr><td>Total</td><td class="n">${fmtShares(m.total_supply)}</td></tr>
        <tr><td>Max</td><td class="n">${m.max_supply ? fmtShares(m.max_supply) : 'none (uncapped)'}</td></tr>
        <tr><td colspan="2" class="src">id: ${esc(m.id)} · price used: ${usdQuote && state.price != null ? 'chart' : 'CoinGecko'} · supply updated ${esc(m.lastUpdated || '')}</td></tr>
      </table></details>
      ${warns.length ? `<div class="w">${warns.map(esc).join('<br>')}</div>` : ''}`;
  }

  // ---- boot ----------------------------------------------------------------------------------
  async function boot() {
    calc = await import(chrome.runtime.getURL('lib/calc.js'));
    state.settings = await chrome.storage.sync.get(state.settings);
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'sync') return;
      for (const k of Object.keys(ch)) state.settings[k] = ch[k].newValue;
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
    setInterval(onChange, 3000);
    onChange();
    render();
  }
  boot();
})();
