// Carton-band contract pricing (1 Dec 2026, first customer: Baby Kingdom, quote TCG-QT-2026-1029-01 Rev.1).
// Browser-safe (no imports): used by the contract order page and by POST /api/jobs/trip.
//
// Price is per delivery address (drop), by the largest box on that drop:
//   Large  (cot, pram, car seat): base covers 1 large + up to 5 small; each extra large / medium / small adds its own rate
//   Medium (≤60x40x40 cm, 20 kg): base covers up to 3 medium; extra medium and every small add their own rate
//   Small  (≤40x30x30 cm, 10 kg): base covers up to 5; each extra small adds its rate
// Quote wording: "the highest base rate applies and the other cartons are charged at the additional-carton rate".
// Cot assembly is added per cot; Sentosa / Jurong Island / Tuas adds a restricted-area surcharge per drop. Rules live in customer_rate_cards.price_rules so another customer can get other numbers.

export const DEFAULT_CARTON_RULES = {
  small: { base: 15, incl: 5, extra: 2 },
  medium: { base: 20, incl: 3, extra: 4 },
  large: { base: 30, incl: 1, incl_small: 5, extra: 8 },
  cot_assembly: 10,
  restricted_area: 10,
};

// Restricted-area drops (quote: Sentosa / Jurong Island / Tuas +S$10 per drop), by address text
export const RESTRICTED_AREA_RE = /\b(sentosa|jurong island|tuas)\b/i;
export function isRestrictedArea(drop) {
  const flag = String(drop?.restricted ?? '').trim().toLowerCase();
  if (['y', 'yes', '1', 'true'].includes(flag) || drop?.restricted === true) return true;
  return RESTRICTED_AREA_RE.test(String(drop?.address || ''));
}

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const qty = (v) => {
  const n = Math.floor(Number(String(v ?? '').trim() || 0));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 99) : 0;
};

export function isCartonCard(card) {
  return card?.pricing_model === 'carton_bands';
}

export function cartonRules(card) {
  const r = card?.price_rules && typeof card.price_rules === 'object' ? card.price_rules : {};
  const d = DEFAULT_CARTON_RULES;
  return {
    small: { ...d.small, ...(r.small || {}) },
    medium: { ...d.medium, ...(r.medium || {}) },
    large: { ...d.large, ...(r.large || {}) },
    cot_assembly: r.cot_assembly ?? d.cot_assembly,
    restricted_area: r.restricted_area ?? d.restricted_area,
  };
}

/** Clean box counts from a form row / spreadsheet row. */
export function cartonCounts(drop) {
  return { small: qty(drop?.small), medium: qty(drop?.medium), large: qty(drop?.large), cot: qty(drop?.cot) };
}

/** Price of one drop, or 0 if it has no boxes. */
export function cartonDropPrice(rules, drop) {
  const R = rules || DEFAULT_CARTON_RULES;
  const { small: s, medium: m, large: l, cot } = cartonCounts(drop);
  let price = 0;
  if (l > 0) {
    price = R.large.base
      + Math.max(0, l - R.large.incl) * R.large.extra
      + m * R.medium.extra
      + Math.max(0, s - R.large.incl_small) * R.small.extra;
  } else if (m > 0) {
    price = R.medium.base
      + Math.max(0, m - R.medium.incl) * R.medium.extra
      + s * R.small.extra;
  } else if (s > 0) {
    price = R.small.base + Math.max(0, s - R.small.incl) * R.small.extra;
  }
  if (price > 0) price += cot * R.cot_assembly + (isRestrictedArea(drop) ? (R.restricted_area || 0) : 0);
  return r2(price);
}

/** "2 large, 3 small + 1 cot assembly" */
export function cartonSummary(drop) {
  const c = cartonCounts(drop);
  const parts = [];
  if (c.large) parts.push(`${c.large} large`);
  if (c.medium) parts.push(`${c.medium} medium`);
  if (c.small) parts.push(`${c.small} small`);
  let t = parts.length ? `${parts.join(', ')} carton${c.large + c.medium + c.small > 1 ? 's' : ''}` : '';
  if (c.cot) t += ` + ${c.cot} cot assembly`;
  if (t && isRestrictedArea(drop)) t += ' (restricted area)';
  return t;
}

/** One-line rate summary for banners. */
export function cartonRateLine(rules) {
  const R = rules || DEFAULT_CARTON_RULES;
  return `Small S$${R.small.base} (up to ${R.small.incl}, +S$${R.small.extra} each more) · Medium S$${R.medium.base} (up to ${R.medium.incl}, +S$${R.medium.extra}) · Large S$${R.large.base} (1 large + ${R.large.incl_small} small, +S$${R.large.extra} per large) · Cot assembly S$${R.cot_assembly} · Sentosa / Jurong Island / Tuas +S$${R.restricted_area} · mixed sizes: highest base rate, other cartons at the additional rate`;
}
