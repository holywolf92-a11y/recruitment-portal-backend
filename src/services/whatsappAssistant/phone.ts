/**
 * Exact phone matching for WhatsApp senders.
 *
 * Records used to be found with `phone ilike %digits%`, so a stored number that merely
 * contained the sender's digits could match the wrong person. Here a database search may
 * still use a loose filter to find candidates, but a row only counts when both numbers are
 * the same after normalising (country code, leading 0, punctuation).
 */

export function phoneDigits(value: string | null | undefined): string {
  return String(value || '').replace(/\D/g, '');
}

/** International digits without "+"; Pakistani national numbers (03xx…) get 92 in front. */
export function canonicalPhone(value: string | null | undefined): string {
  let d = phoneDigits(value);
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('03')) return `92${d.slice(1)}`;
  if (d.length === 10 && d.startsWith('3')) return `92${d}`;
  if (d.startsWith('920') && d.length === 13) return `92${d.slice(3)}`; // "+92 0300…" typed with the trunk 0
  return d;
}

export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalPhone(a);
  return ca.length >= 8 && ca === canonicalPhone(b);
}

/** Spellings a number is commonly stored in, for an exact `in (...)` filter. */
export function phoneLookupVariants(value: string | null | undefined): string[] {
  const c = canonicalPhone(value);
  if (!c) return [];
  const out = new Set<string>([c, `+${c}`]);
  if (c.startsWith('92') && c.length === 12) {
    const national = c.slice(2);
    out.add(`0${national}`);
    out.add(national);
  }
  return [...out];
}

/** Last digits used for a loose search whose rows are then checked with samePhone(). */
export function phoneSearchKey(value: string | null | undefined): string | null {
  const c = canonicalPhone(value);
  if (c.length < 8) return null;
  return c.slice(-9);
}

/** PostgREST `or` filter for a phone column: exact spellings plus a loose search to re-check in code. */
export function phoneOrFilter(column: string, value: string | null | undefined): string | null {
  const variants = phoneLookupVariants(value).map((v) => `"${v}"`);
  const key = phoneSearchKey(value);
  if (!variants.length || !key) return null;
  return `${column}.in.(${variants.join(',')}),${column}.ilike.%${key}%`;
}
