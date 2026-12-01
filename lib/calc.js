// Pure math. Shared by the content script (recomputes on every price tick) and tests. No network.

/** Treasury stock method: incremental shares = n * (1 - K/P) when in the money, else 0. */
export function tsm(n, strike, price) {
  if (!n) return 0;
  if (strike == null || !(price > 0)) return null; // cannot compute
  return price > strike ? n * (1 - strike / price) : 0;
}

/**
 * @param c  components from sec.extractComponents
 * @param opts.price live price of the charted share class
 * @param opts.method 'tsm' (default) | 'gross'
 * @param opts.includeReserve add shares still available for grant
 */
export function computeStock(c, { price, method = 'tsm', includeReserve = false } = {}) {
  const lines = [];
  const warn = [];
  const add = (label, src, shares, note) => lines.push({ label, src: src || null, shares: shares || 0, note });

  const basic = c.outstanding?.val || 0;
  add('Basic shares (all classes)', c.outstanding, basic, c.outstanding?.unitNote);

  // Options and warrants: treasury stock method (default) or gross.
  const dilutive = (label, x) => {
    if (!x) return add(label, null, 0);
    if (method === 'gross') return add(label, x, x.val, 'gross');
    if (x.parts && x.parts.some((p) => p.strike != null)) {
      let sum = 0;
      let missing = 0;
      for (const p of x.parts) {
        const s = tsm(p.val, p.strike, price);
        if (s == null) missing += p.val;
        else sum += s;
      }
      if (missing) warn.push(`${label}: no strike tagged for ${fmtShares(missing)}; counted gross`);
      return add(label, x, sum + missing, `TSM per series (gross ${fmtShares(x.val)})`);
    }
    const s = tsm(x.val, x.strike, price);
    if (s == null) {
      warn.push(`${label}: no exercise price tagged; counted gross`);
      return add(label, x, x.val, 'gross (no strike tagged)');
    }
    return add(label, x, s, `TSM @ avg strike $${x.strike.toFixed(2)} (gross ${fmtShares(x.val)})`);
  };
  dilutive('Options', c.options);
  // RSUs have no exercise price, so TSM adds the full count. ASC 260 also treats unrecognized
  // compensation cost as "proceeds"; that is not tagged consistently and is not applied here.
  add('Unvested RSUs/PSUs/RSAs', c.rsus, c.rsus?.val);
  dilutive('Warrants', c.warrants);
  add(
    'Convertible notes (if-converted)',
    c.convertibles,
    c.convertibles?.val,
    c.convertibles?.method === 'antidilutive-table' ? 'anti-dilutive table (floor)' : undefined
  );
  add('Convertible preferred (if-converted)', c.convertPref, c.convertPref?.val, c.convertPref ? 'anti-dilutive table (floor)' : undefined);
  add('Other issuable (earnouts etc.)', c.issuable, c.issuable?.val, c.issuable ? 'company-specific tag; verify' : undefined);
  if (includeReserve) add('Plan reserve (available for grant)', c.reserve, c.reserve?.val, 'reserve ON');

  const fdvShares = lines.reduce((s, l) => s + l.shares, 0);
  return {
    basic,
    fdvShares,
    mc: price > 0 ? basic * price : null,
    fdv: price > 0 ? fdvShares * price : null,
    ratio: basic ? fdvShares / basic : null,
    lines,
    warn,
    method,
  };
}

/** Crypto: MC = circulating x price; FDV = max x price, else total x price (labelled uncapped). */
export function computeCrypto(s, price) {
  const supply = s.max_supply || s.total_supply || null;
  const uncapped = !s.max_supply;
  return {
    mc: s.circulating_supply && price ? s.circulating_supply * price : null,
    fdv: supply && price ? supply * price : null,
    fdvLabel: uncapped ? 'FDV (total supply; uncapped)' : 'FDV (max supply)',
    ratio: supply && s.circulating_supply ? supply / s.circulating_supply : null,
    pctCirculating: supply && s.circulating_supply ? (100 * s.circulating_supply) / supply : null,
  };
}

export function fmtShares(n) {
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}

export function fmtUsd(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}
