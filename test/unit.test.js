import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/parse.js';
import { parseInstance, pickShares } from '../lib/xbrl.js';
import { tsm, computeStock, computeCrypto } from '../lib/calc.js';
import { normalizeTicker, extractComponents } from '../lib/sec.js';

const { parseTitle, parseSymbolParam, splitCryptoPair } = globalThis.TrueFDVParse;

test('parseTitle: formats observed on tradingview.com 2026-11-30', () => {
  assert.deepEqual(parseTitle('AAPL 354.00 ▼ −1.27%'), { ticker: 'AAPL', price: 354 });
  assert.deepEqual(parseTitle('BTCUSDT 59,745.13 ▼ −0.45%'), { ticker: 'BTCUSDT', price: 59745.13 });
  assert.deepEqual(parseTitle('BRK.B 574.12 ▼ −1.15%'), { ticker: 'BRK.B', price: 574.12 });
  assert.deepEqual(parseTitle('ETHUSD 1,665.60 ▲ +0.67%'), { ticker: 'ETHUSD', price: 1665.6 });
  assert.deepEqual(parseTitle('AAPL'), { ticker: 'AAPL', price: null });
  assert.deepEqual(parseTitle('(2) SPCX 137.06 ▲ +0.39% Unnamed'), { ticker: 'SPCX', price: 137.06 });
  assert.equal(parseTitle('Live stock, index, futures, Forex and Bitcoin charts on TradingView'), null);
});

test('parseSymbolParam', () => {
  assert.deepEqual(parseSymbolParam('https://www.tradingview.com/chart/?symbol=NASDAQ%3ASPCX'), { exchange: 'NASDAQ', ticker: 'SPCX' });
  assert.deepEqual(parseSymbolParam('https://www.tradingview.com/chart/abc/?symbol=AAPL'), { exchange: null, ticker: 'AAPL' });
  assert.equal(parseSymbolParam('https://www.tradingview.com/chart/'), null);
});

test('splitCryptoPair: longest suffix first', () => {
  assert.deepEqual(splitCryptoPair('BTCUSD'), { base: 'BTC', quote: 'USD', usdLike: true });
  assert.deepEqual(splitCryptoPair('BTCUSDT'), { base: 'BTC', quote: 'USDT', usdLike: true });
  assert.deepEqual(splitCryptoPair('BTCUSDT.P'), { base: 'BTC', quote: 'USDT', usdLike: true });
  assert.deepEqual(splitCryptoPair('BTCUSD.P'), { base: 'BTC', quote: 'USD', usdLike: true });
  assert.deepEqual(splitCryptoPair('SOLPERP'), { base: 'SOL', quote: null, usdLike: true });
  assert.deepEqual(splitCryptoPair('ETHBTC'), { base: 'ETH', quote: 'BTC', usdLike: false });
  assert.deepEqual(splitCryptoPair('SOLEUR'), { base: 'SOL', quote: 'EUR', usdLike: false });
  assert.deepEqual(splitCryptoPair('ETH'), { base: 'ETH', quote: null, usdLike: true }); // never strip to empty
  assert.deepEqual(splitCryptoPair('BUSDUSDT'), { base: 'BUSD', quote: 'USDT', usdLike: true });
});

test('normalizeTicker', () => {
  assert.equal(normalizeTicker('brk.b'), 'BRK-B');
  assert.equal(normalizeTicker('BF/B'), 'BF-B');
});

test('tsm', () => {
  assert.equal(tsm(100, 10, 20), 50);
  assert.equal(tsm(100, 30, 20), 0); // out of the money
  assert.equal(tsm(100, null, 20), null);
  assert.equal(tsm(0, 10, 20), 0);
});

const ctx = (id, date, dims = {}, duration = false) =>
  `<context id="${id}"><entity><identifier scheme="x">1</identifier>${
    Object.keys(dims).length
      ? `<segment>${Object.entries(dims).map(([a, m]) => `<xbrldi:explicitMember dimension="${a}">${m}</xbrldi:explicitMember>`).join('')}</segment>`
      : ''
  }</entity><period>${duration ? `<startDate>2025-01-01</startDate><endDate>${date}</endDate>` : `<instant>${date}</instant>`}</period></context>`;
const fact = (concept, c, v, unit = 'shares') => `<${concept} contextRef="${c}" unitRef="${unit}" decimals="0">${v}</${concept}>`;
const doc = (...parts) =>
  `<xbrl><unit id="shares"><measure>xbrli:shares</measure></unit><unit id="usdPerShare"><divide><unitNumerator><measure>iso4217:USD</measure></unitNumerator><unitDenominator><measure>xbrli:shares</measure></unitDenominator></divide></unit>${parts.join('')}</xbrl>`;

test('pickShares: sums classes when no total exists (companyfacts drops these)', () => {
  const p = parseInstance(
    doc(
      ctx('a', '2026-10-21', { 'us-gaap:StatementClassOfStockAxis': 'us-gaap:CommonClassAMember' }),
      ctx('b', '2026-10-21', { 'us-gaap:StatementClassOfStockAxis': 'us-gaap:CommonClassBMember' }),
      fact('dei:EntityCommonStockSharesOutstanding', 'a', 5888000000),
      fact('dei:EntityCommonStockSharesOutstanding', 'b', 827000000)
    )
  );
  const r = pickShares(p, ['dei:EntityCommonStockSharesOutstanding'], { reportDate: '2026-09-30' });
  assert.equal(r.val, 6715000000);
  assert.equal(r.parts.length, 2);
});

test('pickShares: total wins over breakdown; stale and subsequent-event facts handled', () => {
  const p = parseInstance(
    doc(
      ctx('t', '2025-12-31'),
      ctx('m', '2025-12-31', { 'us-gaap:AwardTypeAxis': 'us-gaap:RestrictedStockUnitsRSUMember' }),
      ctx('old', '2021-07-23'),
      ctx('later', '2026-02-10', { 'us-gaap:DebtInstrumentAxis': 'x:NewNoteMember' }),
      fact('us-gaap:Foo', 't', 100),
      fact('us-gaap:Foo', 'm', 60),
      fact('us-gaap:Bar', 'old', 44000000),
      fact('us-gaap:Foo', 'later', 7)
    )
  );
  assert.equal(pickShares(p, ['us-gaap:Foo'], { reportDate: '2025-12-31' }).val, 100);
  assert.equal(pickShares(p, ['us-gaap:Bar'], { reportDate: '2025-12-31' }), null); // stale
});

test('pickShares: two-dimension convertibles (DebtInstrument x Class) recurse correctly', () => {
  const D = 'us-gaap:DebtInstrumentAxis';
  const C = 'us-gaap:StatementClassOfStockAxis';
  const p = parseInstance(
    doc(
      ctx('n1', '2025-12-31', { [D]: 'x:N2028Member', [C]: 'us-gaap:CommonClassAMember' }, true),
      ctx('n2', '2025-12-31', { [D]: 'x:N2029Member', [C]: 'us-gaap:CommonClassAMember' }, true),
      ctx('rng', '2025-12-31', { [D]: 'x:N2029Member', 'srt:RangeAxis': 'srt:MaximumMember' }, true),
      fact('us-gaap:DebtInstrumentConvertibleNumberOfEquityInstruments', 'n1', 5513489),
      fact('us-gaap:DebtInstrumentConvertibleNumberOfEquityInstruments', 'n2', 4461600),
      fact('us-gaap:DebtInstrumentConvertibleNumberOfEquityInstruments', 'rng', 999999999)
    )
  );
  const r = pickShares(p, ['us-gaap:DebtInstrumentConvertibleNumberOfEquityInstruments'], {
    reportDate: '2025-12-31',
    instantOnly: false,
    preferAxes: [D],
  });
  assert.equal(r.val, 5513489 + 4461600);
});

test('extractComponents + computeStock: BRK-style class ratio and TSM with tagged strike', () => {
  const C = 'us-gaap:StatementClassOfStockAxis';
  const xml = doc(
    ctx('a', '2026-10-28', { [C]: 'us-gaap:CommonClassAMember' }),
    ctx('b', '2026-10-28', { [C]: 'us-gaap:CommonClassBMember' }),
    ctx('q', '2026-09-30'),
    fact('dei:EntityCommonStockSharesOutstanding', 'a', 480476),
    fact('dei:EntityCommonStockSharesOutstanding', 'b', 1403805594),
    fact('us-gaap:ShareBasedCompensationArrangementByShareBasedPaymentAwardOptionsOutstandingNumber', 'q', 1000000),
    fact('us-gaap:ShareBasedCompensationArrangementByShareBasedPaymentAwardOptionsOutstandingWeightedAverageExercisePrice', 'q', 100, 'usdPerShare')
  );
  const docs = [{ filing: { form: '10-Q', accession: 'x', reportDate: '2026-09-30' }, url: 'u', parsed: parseInstance(xml) }];
  const c = extractComponents(1067983, docs);
  assert.equal(c.outstanding.val, 480476 * 1500 + 1403805594);
  assert.equal(c.options.strike, 100);

  const tsmR = computeStock(c, { price: 400, method: 'tsm' });
  const opt = tsmR.lines.find((l) => l.label === 'Options');
  assert.equal(opt.shares, 750000); // 1M * (1 - 100/400)
  const grossR = computeStock(c, { price: 400, method: 'gross' });
  assert.equal(grossR.lines.find((l) => l.label === 'Options').shares, 1000000);
  assert.equal(computeStock(c, { price: 50, method: 'tsm' }).lines.find((l) => l.label === 'Options').shares, 0);
});

test('computeCrypto', () => {
  const btc = computeCrypto({ circulating_supply: 20e6, total_supply: 20.1e6, max_supply: 21e6 }, 100);
  assert.equal(btc.mc, 2e9);
  assert.equal(btc.fdv, 2.1e9);
  assert.equal(btc.fdvLabel, 'FDV (max supply)');
  const eth = computeCrypto({ circulating_supply: 120e6, total_supply: 120e6, max_supply: null }, 10);
  assert.equal(eth.fdvLabel, 'FDV (total supply; uncapped)');
  assert.equal(eth.pctCirculating, 100);
});

import { fetchStock, sharesFromCompanyFacts } from '../lib/sec.js';

const cfFixture = {
  cik: 1234,
  facts: {
    dei: { EntityCommonStockSharesOutstanding: { units: { shares: [
      { end: '2026-08-01', val: 90, accn: '0001-26-000001', form: 'S-1', filed: '2026-08-05' },
      { end: '2025-01-01', val: 70, accn: '0001-25-000001', form: '10-12B', filed: '2025-01-05' },
    ] } } },
  },
};

test('sharesFromCompanyFacts: latest dei count; balance-sheet total preferred when recent enough', () => {
  assert.equal(sharesFromCompanyFacts(cfFixture).val, 90);
  assert.equal(sharesFromCompanyFacts(cfFixture).method, 'companyfacts');
  const withBs = structuredClone(cfFixture);
  withBs.facts['us-gaap'] = { CommonStockSharesOutstanding: { units: { shares: [
    { end: '2026-06-30', val: 120, accn: '0001-26-000001', form: 'S-1', filed: '2026-08-05' },
  ] } } };
  assert.equal(sharesFromCompanyFacts(withBs).val, 120); // 32 days apart: total wins (covers all classes)
  assert.equal(sharesFromCompanyFacts({ cik: 1, facts: {} }), null);
});

test('fetchStock: no 10-K/10-Q yet -> market cap still available, FDV flagged partial', async () => {
  const sub = { name: 'NewCo', filings: { recent: { form: ['S-1'], accessionNumber: ['a'], reportDate: [''], filingDate: [''], primaryDocument: [''], isXBRL: [1], isInlineXBRL: [1] } } };
  const fake = { submissions: async () => sub, companyfacts: async () => cfFixture, instanceFor: async () => { throw new Error('should not be called'); } };
  const s = await fetchStock(fake, 1234);
  assert.equal(s.components.outstanding.val, 90);
  assert.match(s.partial, /no XBRL 10-K/);
  const r = computeStock(s.components, { price: 10 });
  assert.equal(r.mc, 900);
});

test('fetchStock: instance download failure falls back too', async () => {
  const sub = { name: 'X', filings: { recent: { form: ['10-Q'], accessionNumber: ['a'], reportDate: ['2026-09-30'], filingDate: [''], primaryDocument: [''], isXBRL: [1], isInlineXBRL: [1] } } };
  const fake = { submissions: async () => sub, companyfacts: async () => cfFixture, instanceFor: async () => { throw new Error('SEC 404'); } };
  const s = await fetchStock(fake, 1234);
  assert.equal(s.components.outstanding.val, 90);
  assert.match(s.partial, /404/);
});
