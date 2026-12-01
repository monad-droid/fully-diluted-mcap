// SEC EDGAR pipeline: ticker -> CIK -> latest 10-K/10-Q XBRL instance -> share counts.
import { parseInstance, pickShares, pickPerShare, isSharesUnit } from './xbrl.js';

export class SecBlockedError extends Error {}

const G = 'us-gaap:';
const CLASS_AXIS = [G + 'StatementClassOfStockAxis'];

// Known share classes whose economics are NOT 1:1. Value = units of the cheaper class per share.
// Without this, summing raw class counts badly misstates the cap (e.g. one BRK-A = 1,500 BRK-B).
// Keyed by CIK; member local-name -> multiplier into the "B-equivalent" unit.
export const CLASS_RATIOS = {
  1067983: { unit: 'Class B', members: { CommonClassAMember: 1500, CommonClassBMember: 1 } },
};

export const CONCEPTS = {
  outstanding: ['dei:EntityCommonStockSharesOutstanding'],
  outstandingBalanceSheet: [G + 'CommonStockSharesOutstanding'],
  options: [G + 'ShareBasedCompensationArrangementByShareBasedPaymentAwardOptionsOutstandingNumber'],
  rsus: [G + 'ShareBasedCompensationArrangementByShareBasedPaymentAwardEquityInstrumentsOtherThanOptionsNonvestedNumber'],
  warrants: [G + 'ClassOfWarrantOrRightOutstanding'],
  convertibles: [G + 'DebtInstrumentConvertibleNumberOfEquityInstruments'],
  reserve: [G + 'ShareBasedCompensationArrangementByShareBasedPaymentAwardNumberOfSharesAvailableForGrant'],
};

// "Issuable" shares: earnouts / contingent consideration. Mostly company-specific (extension) tags.
const ISSUABLE_RE = /earn.?out|issuable|contingent(ly)?(issuable|consideration).*share|sharesheldinescrow/i;
// Company-specific convertible tags, e.g. sofi:DebtInstrumentConvertibleSharesIssuable.
const CUSTOM_CONVERT_RE = /convertib.*(shares|equityinstruments|issuable)|sharesissuableupon.*conversion/i;
const ISSUABLE_EXCLUDE = /convert|authorized|issued(?!or)|repurchase|perShare|price|fairvalue|weighted|granted|vested|forfeit|exercised/i;

export function makeSec({ fetchImpl = fetch, userAgent, minIntervalMs = 150 } = {}) {
  let last = 0;
  let chain = Promise.resolve();
  // Serialize SEC calls and keep >= minIntervalMs between them (SEC limit is 10 req/s).
  const throttled = (fn) => {
    const run = chain.then(async () => {
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      return fn();
    });
    chain = run.catch(() => {});
    return run;
  };

  async function get(url, as = 'json') {
    return throttled(async () => {
      const headers = userAgent ? { 'User-Agent': userAgent } : {};
      const res = await fetchImpl(url, { headers });
      if (res.status === 403) throw new SecBlockedError('SEC blocked request: set your email in settings');
      if (!res.ok) throw new Error(`SEC ${res.status} for ${url}`);
      return as === 'json' ? res.json() : res.text();
    });
  }

  return {
    get,
    tickers: () => get('https://www.sec.gov/files/company_tickers.json'),
    submissions: (cik) => get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`),
    companyfacts: (cik) => get(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`),
    async instanceFor(cik, accession) {
      const folder = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, '')}`;
      const idx = await get(`${folder}/index.json`);
      const names = idx.directory.item.map((i) => i.name);
      const inst =
        names.find((n) => /_htm\.xml$/i.test(n)) ||
        names.find((n) => /\.xml$/i.test(n) && !/(_cal|_def|_lab|_pre|FilingSummary|MetaLinks)/i.test(n));
      if (!inst) throw new Error(`No XBRL instance in ${accession}`);
      return { url: `${folder}/${inst}`, xml: await get(`${folder}/${inst}`, 'text') };
    },
  };
}

export const normalizeTicker = (t) => t.trim().toUpperCase().replace(/[./]/g, '-');

export function buildTickerIndex(json) {
  const map = {};
  for (const v of Object.values(json)) map[v.ticker.toUpperCase()] = { cik: v.cik_str, title: v.title };
  return map;
}

/** Latest 10-Q/10-K (and amendments) plus the latest 10-K, from the submissions JSON. */
export function pickFilings(sub) {
  const r = sub.filings.recent;
  const rows = r.form.map((form, i) => ({
    form,
    accession: r.accessionNumber[i],
    reportDate: r.reportDate[i],
    filingDate: r.filingDate[i],
    primaryDocument: r.primaryDocument[i],
    xbrl: r.isXBRL[i] === 1 || r.isInlineXBRL[i] === 1,
  }));
  const periodic = rows.filter((x) => /^(10-K|10-Q|20-F|40-F)(\/A)?$/.test(x.form) && x.xbrl);
  const latest = periodic[0] || null;
  const latestAnnual = periodic.find((x) => /^(10-K|20-F|40-F)/.test(x.form)) || null;
  return { latest, latestAnnual };
}

function applyClassRatios(cik, pick) {
  const ratios = CLASS_RATIOS[cik];
  if (!ratios || !pick || !pick.parts) return pick;
  const parts = pick.parts.map((p) => {
    const mult = ratios.members[p.member] ?? 1;
    return { ...p, mult, equiv: p.val * mult };
  });
  return { ...pick, parts, val: parts.reduce((s, p) => s + p.equiv, 0), unitNote: `${ratios.unit}-equivalent` };
}

/**
 * Extract all FDV components from one or two parsed instances.
 * `docs` is ordered newest first; for each component the newest doc that has it wins.
 */
export function extractComponents(cik, docs) {
  const firstHit = (fn) => {
    for (const d of docs) {
      const r = fn(d.parsed, d.filing.reportDate);
      if (r && r.val > 0)
        return { ...r, form: d.filing.form, accession: d.filing.accession, reportDate: d.filing.reportDate, url: d.url };
    }
    return null;
  };

  let outstanding = firstHit((p, rd) =>
    pickShares(p, CONCEPTS.outstanding, { reportDate: rd, preferAxes: CLASS_AXIS }));
  if (!outstanding)
    outstanding = firstHit((p, rd) =>
    pickShares(p, CONCEPTS.outstandingBalanceSheet, { reportDate: rd, preferAxes: CLASS_AXIS }));
  outstanding = applyClassRatios(cik, outstanding);

  const options = firstHit((p, rd) => pickShares(p, CONCEPTS.options, { reportDate: rd }));
  const rsus = firstHit((p, rd) =>
    pickShares(p, CONCEPTS.rsus, { reportDate: rd, preferAxes: [G + 'AwardTypeAxis'] })
  );
  const warrants = firstHit((p, rd) =>
    pickShares(p, CONCEPTS.warrants, { reportDate: rd, preferAxes: [G + 'ClassOfWarrantOrRightAxis'] })
  );

  // Strike prices for the treasury stock method, taken from the same filing as the share count
  // they belong to so count and price describe the same date.
  const docFor = (x) => x && docs.find((d) => d.filing.accession === x.accession);
  if (options) {
    const d = docFor(options);
    const px = pickPerShare(
      d.parsed,
      [G + 'ShareBasedCompensationArrangementByShareBasedPaymentAwardOptionsOutstandingWeightedAverageExercisePrice'],
      { reportDate: d.filing.reportDate }
    );
    options.strike = px?.total ?? null;
  }
  if (warrants) {
    const d = docFor(warrants);
    const px = pickPerShare(
      d.parsed,
      [G + 'ClassOfWarrantOrRightExercisePriceOfWarrantsOrRights1', G + 'ClassOfWarrantOrRightExercisePriceOfWarrantsOrRights'],
      { reportDate: d.filing.reportDate, axis: G + 'ClassOfWarrantOrRightAxis' }
    );
    warrants.strike = px?.total ?? null;
    if (warrants.parts && px)
      warrants.parts = warrants.parts.map((p) => ({
        ...p,
        strike: px.byMember[p.member.split(' / ')[0]] ?? px.total ?? null,
      }));
  }
  const convertibles =
    firstHit((p, rd) =>
      pickShares(p, CONCEPTS.convertibles, { reportDate: rd, instantOnly: false, preferAxes: [G + 'DebtInstrumentAxis'] })
    ) ||
    firstHit((p, rd) =>
      pickShares(p, [], {
        reportDate: rd,
        preferAxes: [G + 'DebtInstrumentAxis'],
        filter: (f) => f.prefix !== 'us-gaap' && f.prefix !== 'dei' && CUSTOM_CONVERT_RE.test(f.name),
      })
    );
  const reserve = firstHit((p, rd) => pickShares(p, CONCEPTS.reserve, { reportDate: rd }));
  const issuable = firstHit((p, rd) =>
    pickShares(p, [], { reportDate: rd,
      filter: (f) =>
        isSharesUnit(f.unit) && ISSUABLE_RE.test(f.name) && !ISSUABLE_EXCLUDE.test(f.name) && f.ctx.instant,
    })
  );

  // Convertible preferred & other as-converted securities: the only consistently tagged source is
  // the anti-dilutive table (a duration fact, by AntidilutiveSecuritiesAxis). It only lists
  // securities excluded from diluted EPS, so it is a floor, used only as a fallback signal.
  const antidilutive = firstHit((p, rd) =>
    pickShares(p, [G + 'AntidilutiveSecuritiesExcludedFromComputationOfEarningsPerShareAmount'], { reportDate: rd,
      instantOnly: false,
      preferAxes: [G + 'AntidilutiveSecuritiesExcludedFromComputationOfEarningsPerShareByAntidilutiveSecuritiesAxis'],
    })
  );
  let convertPref = null;
  if (antidilutive?.parts) {
    const pref = antidilutive.parts.filter((x) => /preferred/i.test(x.member) && /convert/i.test(x.member));
    if (pref.length)
      convertPref = {
        val: pref.reduce((s, x) => s + x.val, 0),
        asOf: antidilutive.asOf,
        form: antidilutive.form,
        url: antidilutive.url,
        concepts: antidilutive.concepts,
        method: 'antidilutive-table',
      };
    if (!convertibles) {
      const debt = antidilutive.parts.filter((x) => /convert/i.test(x.member) && !/preferred/i.test(x.member));
      if (debt.length)
        antidilutive.convertDebtFallback = {
          val: debt.reduce((s, x) => s + x.val, 0),
          asOf: antidilutive.asOf,
          form: antidilutive.form,
          url: antidilutive.url,
          concepts: antidilutive.concepts,
          method: 'antidilutive-table',
        };
    }
  }

  return {
    outstanding,
    options,
    rsus,
    warrants,
    convertibles: convertibles || antidilutive?.convertDebtFallback || null,
    convertPref,
    issuable,
    reserve,
  };
}

/**
 * Fallback share count from companyfacts, used when the filing-instance path gives nothing
 * (no 10-K/10-Q yet, instance missing, tag missing). companyfacts drops dimensional facts, so
 * for multi-class companies the dei cover count may cover one class only; the balance-sheet
 * total (us-gaap:CommonStockSharesOutstanding) is preferred when it is at least as recent.
 */
export function sharesFromCompanyFacts(cf) {
  const pick = (tax, name) => {
    const units = cf?.facts?.[tax]?.[name]?.units?.shares;
    if (!units?.length) return null;
    const best = units.reduce((a, r) =>
      !a || r.end > a.end || (r.end === a.end && (r.filed > a.filed || (r.filed === a.filed && r.val > a.val))) ? r : a
    , null);
    return best && best.val > 0 ? { ...best, concept: `${tax}:${name}` } : null;
  };
  const dei = pick('dei', 'EntityCommonStockSharesOutstanding');
  const bs = pick('us-gaap', 'CommonStockSharesOutstanding');
  // Balance-sheet total is dated at period end, the cover count a few weeks later; allow 120 days.
  const days = (a, b) => (new Date(a) - new Date(b)) / 864e5;
  const r = bs && (!dei || days(dei.end, bs.end) <= 120) ? bs : dei || bs;
  if (!r) return null;
  const folder = `https://www.sec.gov/Archives/edgar/data/${Number(cf.cik)}/${r.accn.replace(/-/g, '')}/`;
  return {
    val: r.val,
    asOf: r.end,
    form: r.form,
    accession: r.accn,
    url: folder,
    concepts: [r.concept],
    parts: null,
    axis: null,
    method: 'companyfacts',
  };
}

export async function fetchStock(sec, cik) {
  const sub = await sec.submissions(cik);
  const { latest, latestAnnual } = pickFilings(sub);
  const filings = [];
  let components = null;
  let partialReason = null;
  try {
    if (!latest) throw new Error('no XBRL 10-K/10-Q/20-F/40-F filed yet');
    filings.push(latest);
    if (latestAnnual && latestAnnual.accession !== latest.accession) filings.push(latestAnnual);
    const docs = [];
    for (const f of filings) {
      const { url, xml } = await sec.instanceFor(cik, f.accession);
      docs.push({ filing: f, url, parsed: parseInstance(xml) });
    }
    components = extractComponents(cik, docs);
  } catch (e) {
    if (e instanceof SecBlockedError) throw e;
    partialReason = String(e.message || e);
  }

  // Market cap must always be available: fall back to companyfacts for the share count.
  if (!components?.outstanding) {
    try {
      const fb = sharesFromCompanyFacts(await sec.companyfacts(cik));
      if (fb) {
        components = { ...(components || {}), outstanding: applyClassRatios(cik, fb) };
        if (!partialReason) partialReason = 'shares outstanding not tagged in latest filing';
      }
    } catch (e) {
      if (e instanceof SecBlockedError) throw e;
    }
  }
  if (!components?.outstanding) throw new Error(`No share count found at SEC (${partialReason || 'unknown'})`);

  return {
    cik,
    name: sub.name,
    filings: filings.map((f) => ({ form: f.form, accession: f.accession, reportDate: f.reportDate })),
    components,
    // When the filing path failed entirely, the FDV components are unknown: FDV must not be shown
    // as equal to MC.
    partial: components.options === undefined ? partialReason : null,
    note: partialReason,
    fetchedAt: Date.now(),
  };
}
