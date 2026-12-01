// CoinGecko pipeline: base symbol -> coin id -> supply + USD price.
// Free public API, no key. Symbols collide (many coins share a ticker); the exact-symbol match with
// the best market-cap rank wins, and the chosen coin's name/id is shown in the panel so it can be checked.

const API = 'https://api.coingecko.com/api/v3';

export class RateLimitedError extends Error {}

export function makeCoinGecko({ fetchImpl = fetch } = {}) {
  async function get(path) {
    const res = await fetchImpl(API + path, { headers: { accept: 'application/json' } });
    if (res.status === 429) throw new RateLimitedError('CoinGecko rate limit hit; retry in a minute');
    if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
    return res.json();
  }

  async function resolveId(symbol) {
    const sym = symbol.toLowerCase();
    const r = await get(`/search?query=${encodeURIComponent(sym)}`);
    const exact = (r.coins || []).filter((c) => (c.symbol || '').toLowerCase() === sym);
    if (!exact.length) return null;
    exact.sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9));
    return { id: exact[0].id, name: exact[0].name, rank: exact[0].market_cap_rank, alternatives: exact.length - 1 };
  }

  async function market(id) {
    const rows = await get(`/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}`);
    const c = rows[0];
    if (!c) return null;
    return {
      id: c.id,
      symbol: c.symbol,
      name: c.name,
      usdPrice: c.current_price,
      circulating_supply: c.circulating_supply,
      total_supply: c.total_supply,
      max_supply: c.max_supply,
      lastUpdated: c.last_updated,
    };
  }

  return { resolveId, market };
}
