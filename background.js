// MV3 service worker: routing, SEC + CoinGecko fetches, caching, SEC User-Agent rule.
import './lib/parse.js';
import { makeSec, buildTickerIndex, normalizeTicker, fetchStock, SecBlockedError } from './lib/sec.js';
import { makeCoinGecko } from './lib/crypto.js';

const { splitCryptoPair, CRYPTO_EXCHANGES } = globalThis.TrueFDVParse;

const DAY = 24 * 3600 * 1000;
const STOCK_TTL = 12 * 3600 * 1000;
const CRYPTO_TTL = 5 * 60 * 1000;
const UA_RULE_ID = 1;

const DEFAULTS = { email: '', debug: false, method: 'tsm', includeReserve: false, layout: 'line-tr' };
const settings = () => chrome.storage.sync.get(DEFAULTS);
const userAgentFor = (email) => `TrueFDV extension ${email}`;

// ---- SEC User-Agent via declarativeNetRequest -------------------------------------------------
async function installUaRule() {
  const { email } = await settings();
  const removeRuleIds = [UA_RULE_ID];
  if (!email) return chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules: [
      {
        id: UA_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'User-Agent', operation: 'set', value: userAgentFor(email) }],
        },
        // requestDomains matches subdomains too: www.sec.gov, data.sec.gov.
        condition: { requestDomains: ['sec.gov'], resourceTypes: ['xmlhttprequest', 'other'] },
      },
    ],
  });
}
chrome.runtime.onInstalled.addListener(installUaRule);
chrome.runtime.onStartup.addListener(installUaRule);
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'sync' && ch.email) installUaRule();
});

// ---- caching ----------------------------------------------------------------------------------
// Parsed results are small; raw XBRL instances (MBs) are never stored.
const mem = new Map();
async function cached(key, ttl, fn) {
  const hit = mem.get(key);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const stored = (await chrome.storage.local.get(key))[key];
  if (stored && Date.now() - stored.t < ttl) {
    mem.set(key, stored);
    return stored.v;
  }
  const v = await fn();
  const entry = { t: Date.now(), v };
  mem.set(key, entry);
  await chrome.storage.local.set({ [key]: entry });
  return v;
}

let secClient = null;
let secEmail = null;
async function sec() {
  const { email } = await settings();
  if (!email) throw new SecBlockedError('SEC blocked request: set your email in settings');
  if (!secClient || secEmail !== email) {
    // The UA header on fetch() is best-effort (browsers may drop it); the DNR rule is the real fix.
    secClient = makeSec({ userAgent: userAgentFor(email), minIntervalMs: 150 });
    secEmail = email;
  }
  return secClient;
}
const cg = makeCoinGecko();

const tickerIndex = async () =>
  cached('sec:tickers', DAY, async () => buildTickerIndex(await (await sec()).tickers()));

// ---- routing ----------------------------------------------------------------------------------
const looksLikeCryptoPair = (t) => /(USDT|USDC|BUSD|USD\.P|PERP|\.P)$/i.test(t);

async function lookup({ ticker, exchange }) {
  const isCryptoVenue = exchange && CRYPTO_EXCHANGES.has(exchange);
  // A known non-crypto venue (NASDAQ, TSX, LSE...) must never fall through to a CoinGecko
  // symbol match: an unrelated token can share the ticker.
  const isStockVenue = exchange && !isCryptoVenue;
  if (!isCryptoVenue) {
    const { email } = await settings();
    if (!email) {
      if (isStockVenue || !looksLikeCryptoPair(ticker))
        return { kind: 'stock', ticker, unavailable: 'Set your email in the extension popup (SEC requires it)' };
    } else {
      const idx = await tickerIndex();
      const hit = idx[normalizeTicker(ticker)];
      if (hit) {
        try {
          const data = await cached(`stock:${hit.cik}`, STOCK_TTL, async () => fetchStock(await sec(), hit.cik));
          return { kind: 'stock', ticker, cik: hit.cik, title: hit.title, ...data };
        } catch (e) {
          if (e instanceof SecBlockedError) throw e;
          return { kind: 'stock', ticker, cik: hit.cik, title: hit.title, unavailable: String(e.message || e) };
        }
      }
      if (isStockVenue)
        return { kind: 'stock', ticker, unavailable: `${exchange}:${ticker} is not an SEC filer; no share count source` };
    }
  }

  const pair = splitCryptoPair(ticker);
  const coin = await cached(`cg:id:${pair.base}`, DAY, () => cg.resolveId(pair.base));
  if (!coin) throw new Error(`Not found in SEC list or CoinGecko: ${ticker}`);
  const m = await cached(`cg:mkt:${coin.id}`, CRYPTO_TTL, () => cg.market(coin.id));
  return { kind: 'crypto', ticker, pair, coin, market: m };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'lookup') {
    lookup(msg)
      .then((data) => reply({ ok: true, data }))
      .catch((e) => reply({ ok: false, blocked: e instanceof SecBlockedError, error: String(e.message || e) }));
    return true; // async reply
  }
  if (msg?.type === 'clearCache') {
    mem.clear();
    chrome.storage.local.clear().then(() => reply({ ok: true }));
    return true;
  }
});
