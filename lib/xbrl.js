// Minimal XBRL instance parser. Runs in an MV3 service worker (no DOMParser), so it
// uses regex over the flat instance document SEC publishes as <name>_htm.xml.

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export function parseInstance(xml) {
  const units = {};
  for (const m of xml.matchAll(/<(?:xbrli:)?unit\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:xbrli:)?unit>/g)) {
    const measures = [...m[2].matchAll(/<(?:xbrli:)?measure>([^<]+)</g)].map((x) => x[1].trim());
    units[m[1]] = measures.length === 1 ? measures[0] : measures.join('/');
  }

  const contexts = {};
  for (const m of xml.matchAll(/<(?:xbrli:)?context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:xbrli:)?context>/g)) {
    const body = m[2];
    const instant = /<(?:xbrli:)?instant>([^<]+)</.exec(body);
    const start = /<(?:xbrli:)?startDate>([^<]+)</.exec(body);
    const end = /<(?:xbrli:)?endDate>([^<]+)</.exec(body);
    const dims = {};
    for (const d of body.matchAll(/<xbrldi:explicitMember\b[^>]*dimension="([^"]+)"[^>]*>([^<]+)</g)) {
      dims[d[1].trim()] = d[2].trim();
    }
    if (/<xbrldi:typedMember/.test(body)) dims.__typed = true;
    contexts[m[1]] = {
      instant: instant ? instant[1].trim() : null,
      start: start ? start[1].trim() : null,
      end: instant ? instant[1].trim() : end ? end[1].trim() : null,
      dims,
    };
  }

  // Facts: <prefix:Name contextRef=".." unitRef=".." ...>value</prefix:Name>
  const facts = [];
  const re = /<([A-Za-z][\w.-]*):([A-Za-z][\w.-]*)\b([^>]*\bcontextRef="([^"]+)"[^>]*)>([^<]*)<\/\1:\2>/g;
  for (const m of xml.matchAll(re)) {
    const attrs = m[3];
    const unitRef = /\bunitRef="([^"]+)"/.exec(attrs);
    if (!unitRef) continue; // non-numeric
    const ctx = contexts[m[4]];
    if (!ctx) continue;
    const val = Number(decode(m[5]).trim());
    if (!Number.isFinite(val)) continue;
    facts.push({
      prefix: m[1],
      name: m[2],
      concept: `${m[1]}:${m[2]}`,
      unit: units[unitRef[1]] || unitRef[1],
      val,
      ctx,
      dimCount: Object.keys(ctx.dims).length,
    });
  }
  return { facts, contexts, units };
}

export const isSharesUnit = (u) => /(^|:)shares$/i.test(u || '');

const local = (q) => q.replace(/^.*:/, '');
const SKIP_AXES = /RangeAxis|ScenarioAxis|StatisticalMeasurementAxis|SubsequentEventTypeAxis/;

/**
 * Pick a share count for `concepts` from a parsed instance.
 *
 * Date: facts dated at the filing's period end (`reportDate`) win; otherwise the latest date
 * on/after it (cover-page counts are dated after period end). Facts dated before the period
 * end are history (comparatives, old merger dates) and are rejected as stale.
 *
 * Aggregation (companyfacts can't do this; it drops every dimensional fact):
 *  - a dimensionless fact at that date is the reported total and is used as-is;
 *  - otherwise sum along an axis (preferred axes first), recursing into each member's
 *    group when that member is itself only reported broken down by another axis.
 */
export function pickShares(parsed, concepts, { preferAxes = [], instantOnly = true, filter, reportDate } = {}) {
  const list = Array.isArray(concepts) ? concepts : [concepts];
  let cands = parsed.facts.filter(
    (f) =>
      (list.includes(f.concept) || (filter && filter(f))) &&
      isSharesUnit(f.unit) &&
      (!instantOnly || f.ctx.instant) &&
      !f.ctx.dims.__typed &&
      !Object.keys(f.ctx.dims).some((a) => SKIP_AXES.test(a))
  );
  if (reportDate) cands = cands.filter((f) => f.ctx.end >= reportDate);
  if (!cands.length) return null;
  const dates = [...new Set(cands.map((f) => f.ctx.end))].sort();
  const date = reportDate && dates.includes(reportDate) ? reportDate : dates[dates.length - 1];
  const atDate = cands.filter((f) => f.ctx.end === date);

  const parts = [];
  const total = (facts, fixed, path) => {
    const fixedKeys = Object.keys(fixed);
    const base = facts.filter((f) => f.dimCount === fixedKeys.length);
    if (base.length) {
      // Several distinct concepts (pattern filter) are summed; repeats of one concept are not.
      const byConcept = new Map();
      for (const f of base) byConcept.set(f.concept, Math.max(byConcept.get(f.concept) || 0, f.val));
      const v = [...byConcept.values()].reduce((a, b) => a + b, 0);
      if (path.length) parts.push({ member: path.join(' / '), val: v, concepts: [...byConcept.keys()] });
      return { v, concepts: [...byConcept.keys()], axes: [] };
    }
    const counts = new Map();
    for (const f of facts)
      for (const a of Object.keys(f.ctx.dims)) if (!(a in fixed)) counts.set(a, (counts.get(a) || 0) + 1);
    if (!counts.size) return null;
    const axis =
      preferAxes.find((a) => counts.has(a)) || [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a))[0];
    const groups = new Map();
    for (const f of facts) {
      const m = f.ctx.dims[axis];
      if (!m) continue;
      if (!groups.has(m)) groups.set(m, []);
      groups.get(m).push(f);
    }
    let v = 0;
    const concepts = new Set();
    const axes = [local(axis)];
    for (const [m, g] of groups) {
      const r = total(g, { ...fixed, [axis]: m }, [...path, local(m)]);
      if (!r) continue;
      v += r.v;
      r.concepts.forEach((c) => concepts.add(c));
      r.axes.forEach((a) => axes.includes(a) || axes.push(a));
    }
    return { v, concepts: [...concepts], axes };
  };

  const r = total(atDate, {}, []);
  if (!r || !(r.v > 0)) return null;
  return {
    val: r.v,
    asOf: date,
    concepts: r.concepts,
    parts: parts.length ? parts : null,
    axis: r.axes.join(' > ') || null,
    method: r.axes.length ? 'sum-by-axis' : 'total',
  };
}

const isPerShareUsd = (u) => /usd\/(xbrli:)?shares$/i.test((u || '').replace(/iso4217:/i, ''));

/**
 * Per-share USD values (strike prices) on/after reportDate.
 * Returns { total: number|null, byMember: {memberLocalName: price}, asOf }.
 */
export function pickPerShare(parsed, concepts, { reportDate, axis } = {}) {
  let cands = parsed.facts.filter(
    (f) =>
      concepts.includes(f.concept) &&
      isPerShareUsd(f.unit) &&
      !Object.keys(f.ctx.dims).some((a) => SKIP_AXES.test(a))
  );
  if (reportDate) cands = cands.filter((f) => f.ctx.end >= reportDate);
  if (!cands.length) return null;
  const dates = [...new Set(cands.map((f) => f.ctx.end))].sort();
  const date = reportDate && dates.includes(reportDate) ? reportDate : dates[dates.length - 1];
  const at = cands.filter((f) => f.ctx.end === date);
  const plain = at.find((f) => f.dimCount === 0);
  const byMember = {};
  if (axis) for (const f of at) if (f.ctx.dims[axis] && f.dimCount === 1) byMember[local(f.ctx.dims[axis])] = f.val;
  return { total: plain ? plain.val : null, byMember, asOf: date };
}
