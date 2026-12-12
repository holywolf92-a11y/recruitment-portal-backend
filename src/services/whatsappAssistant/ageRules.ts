/**
 * Visa age limits (owner, 12 Dec 2026), limits included:
 *   all countries except Saudi Arabia  18 to 50 years
 *   Saudi Arabia                       22 to 60 years
 *
 * The assistant never asks for the age (the CV shows it) and never decides anyone's case. It
 * mentions the limit only when the customer states an age outside it, or asks for the limit.
 * Code does the comparison, because 18, 22, 50 and 60 are exactly where a model slips.
 *
 * Pure: no database, no network.
 */
import { latinDigits } from './contactRouting';
import type { ReplyLanguage } from './language';
import { countriesMentioned } from './toldInChat';

export const AGE_LIMITS = {
  saudi: { min: 22, max: 60 },
  other: { min: 18, max: 50 },
} as const;
const SAUDI = 'Saudi Arabia';

const AGE_PATTERNS: RegExp[] = [
  // "I am 51", "I'm 51 years old", "im 17 and ..."
  /\b(?:i am|i'm|i’m|im)\s+(\d{2})(?:\s*(?:years?|yrs?)(?:\s*old)?)?\s*(?=$|[.,;!?\n]|(?:and|old|from|male|female|now|but|so|can|yrs?|years?)\b(?!\s*(?:of|exp)))/gi,
  /\b(\d{2})[\s-]*(?:years?|yrs?)[\s-]*old\b/gi,
  // "age 51", "my age is 51", "umar 51 saal", "meri umr 51 hai"
  /\b(?:age|aged|umar|umer|umr)\s*(?:is|=|:|-|hai|to|abhi|about|takreeban)?\s*(\d{2})\b/gi,
  // "51 saal umar", "51 saal ki umar", "51 saal ka hoon / hai", "51 ka hoon"
  /\b(\d{2})\s*(?:saal|sal|years?|yrs?)\s*(?:(?:ki|ka|ke)\s+)?(?:umar|umer|umr|age)\b/gi,
  /\b(\d{2})\s*(?:saal|sal|baras)\s+(?:ka|ki|ke)\s+(?:hoon|hun|hu|hon|hai|hain|ho)\b/gi,
  /\b(\d{2})\s+(?:ka|ki)\s+(?:hoon|hun|hu)\b/gi,
  // "میری عمر 51 سال ہے", "51 سال عمر", "51 سال کا ہوں"
  /عمر\s*(?:اب|ابھی|تقریباً)?\s*(\d{2})/g,
  /(\d{2})\s*(?:سال|برس)\s*(?:کی\s*)?عمر/g,
  /(\d{2})\s*(?:سال|برس)\s*(?:کا|کی)\s*(?:ہوں|ہے)/g,
  /عمري\s*(\d{2})/g,
];

/** The last age the customer stated, or null. "5 saal ka experience" is not an age. */
export function ageStated(text: string): number | null {
  const t = latinDigits(text);
  let found: { at: number; age: number } | null = null;
  for (const re of AGE_PATTERNS) {
    for (const m of t.matchAll(re)) {
      const age = Number(m[1]);
      if (age < 12 || age > 90) continue;
      if (!found || (m.index ?? 0) >= found.at) found = { at: m.index ?? 0, age };
    }
  }
  return found?.age ?? null;
}

export interface AgeAdvice {
  age: number;
  /** outside: no named country allows it; depends: Saudi Arabia and the others differ for this age. */
  kind: 'inside' | 'outside' | 'depends';
  /** Which limits to state. */
  limits: Array<'saudi' | 'other'>;
  countries: string[];
}

const inside = (age: number, l: 'saudi' | 'other') => age >= AGE_LIMITS[l].min && age <= AGE_LIMITS[l].max;

/** Age against the limits of the countries asked about. No country named: both limits count. */
export function ageAdvice(age: number, countries: string[]): AgeAdvice {
  const limits: Array<'saudi' | 'other'> = [];
  if (!countries.length || countries.some((c) => c !== SAUDI)) limits.push('other');
  if (!countries.length || countries.includes(SAUDI)) limits.push('saudi');
  const ok = limits.filter((l) => inside(age, l));
  const kind = ok.length === limits.length ? 'inside' : ok.length ? 'depends' : 'outside';
  return { age, kind, limits, countries };
}

/**
 * What to do about the age in this turn, or null when neither an age nor a country is new in the
 * customer's latest messages (then nothing has changed since it was last answered).
 */
export function ageAdviceForTurn(burstText: string, customerSaid: string): AgeAdvice | null {
  const age = ageStated(burstText) ?? ageStated(customerSaid);
  if (age === null) return null;
  const burstCountries = countriesMentioned(burstText);
  if (ageStated(burstText) === null && !burstCountries.length) return null;
  return ageAdvice(age, burstCountries.length ? burstCountries : countriesMentioned(customerSaid));
}

const LIMIT_EN = {
  other: `${AGE_LIMITS.other.min} to ${AGE_LIMITS.other.max} years for all countries except Saudi Arabia`,
  saudi: `${AGE_LIMITS.saudi.min} to ${AGE_LIMITS.saudi.max} years for Saudi Arabia`,
};

/** The line the model sees in its context block. */
export function ageAdviceLine(a: AgeAdvice, lang: ReplyLanguage): string {
  const who = `the customer is ${a.age} years old, in their own words (${a.countries.length ? `asking about ${a.countries.join(', ')}` : 'no country named yet'}).`;
  const limits = a.limits.map((l) => LIMIT_EN[l]).join('; ');
  if (a.kind === 'inside') {
    return `${who} The age is fine. Say nothing about age or the age limit (unless they ask what the limit is) and carry on as usual.`;
  }
  if (a.kind === 'outside') {
    return `${who} That is outside the limit (${limits}). Tell them this limit politely, like: "${ageLimitText(a.limits, lang)}" Then stop there: no other country's limit, no comment on their case, no rejection, no vacancies link, and do not ask for the CV, the trade or anything else.`;
  }
  return `${who} The visa age limit is ${limits}, so it depends on the country. Tell them both limits politely, like: "${ageLimitText(a.limits, lang)}"${a.countries.length ? '' : ', and ask which country they want'}. No comment on their case.`;
}

/** True when the reply states every limit in the advice (digits only, any language). */
export function statesLimits(reply: string, limits: Array<'saudi' | 'other'>): boolean {
  const numbers = new Set(latinDigits(reply).match(/\d+/g) || []);
  return limits.every((l) => numbers.has(String(AGE_LIMITS[l].min)) && numbers.has(String(AGE_LIMITS[l].max)));
}

/** The reply asks the customer for their age (never allowed: the CV shows it). */
export const ASKS_AGE_RE =
  /\bhow old (are you|r u)\b|\b(what is|what's|tell|share|send|confirm|mention)\b[^.?\n]{0,25}\byour age\b|\byour age\s*\?|\b(aap|ap) ?ki (umar|umer|umr|age) (kya|kitni|bata|likh)|\b(umar|umer|umr|age) (kya|kitni) (hai|he)\b|\b(apni|aapni) (umar|umer|umr|age)\b[^.?\n]{0,20}\b(bata|likh|bhej)|آپ کی عمر (کیا|کتنی)|عمر (کیا|کتنی) ہے|اپنی عمر[^۔؟\n]{0,20}(بتا|لکھ)|كم عمرك/i;

/** The customer asks what the age limit is. */
export const ASKS_AGE_LIMIT_RE =
  /\bage (limit|requirement|criteria)\b|\b(max(imum)?|min(imum)?) age\b|\b(umar|umer|umr|age) ki (had|limit)\b|\b(umar|umer|umr|age) kitni (honi|hona|chahiye)\b|\bkitni (umar|umer|umr|age)\b|عمر کی حد|کتنی عمر|عمر کتنی ہونی/i;

type Lang3 = 'roman_urdu' | 'urdu' | 'english';
const LIMIT_TEXT: Record<Lang3, Record<'other' | 'saudi', string> & { both: string }> = {
  roman_urdu: {
    other: `Visa ke liye umar ki had ${AGE_LIMITS.other.min} se ${AGE_LIMITS.other.max} saal hai.`,
    saudi: `Saudi Arabia ke visa ke liye umar ki had ${AGE_LIMITS.saudi.min} se ${AGE_LIMITS.saudi.max} saal hai.`,
    both: `Visa ke liye umar ki had ${AGE_LIMITS.other.min} se ${AGE_LIMITS.other.max} saal hai, aur Saudi Arabia ke liye ${AGE_LIMITS.saudi.min} se ${AGE_LIMITS.saudi.max} saal.`,
  },
  english: {
    other: `The visa age limit is ${AGE_LIMITS.other.min} to ${AGE_LIMITS.other.max} years.`,
    saudi: `The visa age limit for Saudi Arabia is ${AGE_LIMITS.saudi.min} to ${AGE_LIMITS.saudi.max} years.`,
    both: `The visa age limit is ${AGE_LIMITS.other.min} to ${AGE_LIMITS.other.max} years, and ${AGE_LIMITS.saudi.min} to ${AGE_LIMITS.saudi.max} years for Saudi Arabia.`,
  },
  urdu: {
    other: `ویزا کے لیے عمر کی حد ${AGE_LIMITS.other.min} سے ${AGE_LIMITS.other.max} سال ہے۔`,
    saudi: `سعودی عرب کے ویزا کے لیے عمر کی حد ${AGE_LIMITS.saudi.min} سے ${AGE_LIMITS.saudi.max} سال ہے۔`,
    both: `ویزا کے لیے عمر کی حد ${AGE_LIMITS.other.min} سے ${AGE_LIMITS.other.max} سال ہے، اور سعودی عرب کے لیے ${AGE_LIMITS.saudi.min} سے ${AGE_LIMITS.saudi.max} سال۔`,
  },
};

/** The limits in the customer's language (old fallback reply, and when the model leaves them out). */
export function ageLimitText(limits: Array<'saudi' | 'other'>, lang: ReplyLanguage): string {
  const t = LIMIT_TEXT[lang === 'arabic' ? 'english' : lang];
  return limits.length > 1 ? t.both : t[limits[0] ?? 'other'];
}
