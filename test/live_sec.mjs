// Live check against EDGAR (not part of `npm test`).
// Usage: node test/live_sec.mjs AAPL:354 GOOGL:300 ...   (ticker:price)
import { makeSec, buildTickerIndex, normalizeTicker, fetchStock } from '../lib/sec.js';
import { computeStock, fmtShares, fmtUsd } from '../lib/calc.js';

const sec = makeSec({ userAgent: process.env.SEC_UA || 'TrueFDV extension test@example.com' });
const idx = buildTickerIndex(await sec.tickers());
for (const arg of process.argv.slice(2)) {
  const [t, p] = arg.split(':');
  const price = Number(p || 0);
  const hit = idx[normalizeTicker(t)];
  if (!hit) {
    console.log(t, 'not in SEC list');
    continue;
  }
  const s = await fetchStock(sec, hit.cik);
  console.log(`\n== ${t} @ $${price} ${s.name} filings=${s.filings.map((f) => f.form + '@' + f.reportDate).join(',')}`);
  for (const method of ['tsm', 'gross']) {
    const r = computeStock(s.components, { price, method });
    console.log(` [${method}] MC=${fmtUsd(r.mc)} FDV=${fmtUsd(r.fdv)} x${r.ratio.toFixed(3)} ${r.warn.join('; ')}`);
    if (method === 'tsm')
      for (const l of r.lines)
        console.log(
          `   ${l.label.padEnd(36)} ${fmtShares(l.shares).padStart(9)} ${l.src ? l.src.asOf + ' ' + l.src.form : ''} ${l.note || ''}`
        );
  }
}
