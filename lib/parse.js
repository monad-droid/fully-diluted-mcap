// Shared parsing helpers. Written as a plain script (no import/export) so the same file loads as a
// classic content script, as a side-effect import in the module service worker, and in Node tests.
(function (root) {
  // Observed on tradingview.com/chart (2026-11-30):
  //   "AAPL 354.00 ▼ −1.27%"          (U+2212 minus)
  //   "BTCUSDT 59,745.13 ▼ −0.45%"     (comma thousands)
  //   "BRK.B 574.12 ▼ −1.15%"
  //   "AAPL"                            (briefly, before the first price arrives)
  //   "Live stock, index, futures, Forex and Bitcoin charts on TradingView"  (while loading)
  // An optional "(3) " unread-notification prefix is tolerated.
  const TITLE_RE = /^\s*(?:\(\d+\)\s*)?([A-Z0-9][A-Z0-9._!&\-]*)(?:\s+([0-9][0-9,]*(?:\.[0-9]+)?))?(?:\s+[▲▼]|\s*$|\s+[−+\-])/;

  function parseTitle(title) {
    const m = TITLE_RE.exec(title || '');
    if (!m) return null;
    const price = m[2] ? Number(m[2].replace(/,/g, '')) : null;
    return { ticker: m[1], price: Number.isFinite(price) ? price : null };
  }

  /** "?symbol=NASDAQ:AAPL" -> { exchange: 'NASDAQ', ticker: 'AAPL' } */
  function parseSymbolParam(url) {
    try {
      const s = new URL(url).searchParams.get('symbol');
      if (!s) return null;
      const [a, b] = s.includes(':') ? s.split(':') : [null, s];
      return { exchange: a ? a.toUpperCase() : null, ticker: b.toUpperCase() };
    } catch {
      return null;
    }
  }

  // Quote suffixes, longest first. Perp markers are stripped before the quote currency.
  const PERP = ['USD.P', 'PERP', '.P'];
  const QUOTES = ['USDT', 'USDC', 'BUSD', 'USD', 'EUR', 'BTC', 'ETH'];
  const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'BUSD']);

  /** "BTCUSDT.P" -> { base: 'BTC', quote: 'USDT', usdLike: true } */
  function splitCryptoPair(ticker) {
    let t = ticker.toUpperCase();
    let quote = null;
    for (const p of PERP) {
      if (t.endsWith(p) && t.length > p.length) {
        t = t.slice(0, -p.length);
        if (p === 'USD.P') quote = 'USD';
        break;
      }
    }
    if (!quote)
      for (const q of QUOTES) {
        if (t.endsWith(q) && t.length > q.length) {
          t = t.slice(0, -q.length);
          quote = q;
          break;
        }
      }
    return { base: t, quote, usdLike: quote == null || USD_LIKE.has(quote) };
  }

  const CRYPTO_EXCHANGES = new Set([
    'BINANCE', 'BINANCEUS', 'COINBASE', 'KRAKEN', 'BYBIT', 'OKX', 'BITSTAMP', 'BITFINEX', 'KUCOIN',
    'GEMINI', 'MEXC', 'GATEIO', 'BITGET', 'HTX', 'CRYPTO', 'CRYPTOCAP', 'POLONIEX', 'BITMEX', 'DERIBIT',
    'PYTH', 'UPBIT', 'BITHUMB', 'WHITEBIT', 'CRYPTOCOM', 'INDEX',
  ]);

  root.TrueFDVParse = { parseTitle, parseSymbolParam, splitCryptoPair, CRYPTO_EXCHANGES, USD_LIKE };
})(globalThis);
