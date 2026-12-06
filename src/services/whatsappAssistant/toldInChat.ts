/**
 * What the customer already told us in this chat, found by code in their own words.
 *
 * Owner, 7 Dec 2026: "be context aware, don't ask the same question again". The model only
 * sees the last messages and sometimes misses an early answer ("Russia work permit?"), so code
 * lists the country and the years of experience the customer gave, shows them to the model,
 * and the checks reject a reply that asks for them again.
 */

/** Urdu-script word: no Arabic-script letter directly before or after ("روس" is inside "بھروسہ"). */
function ur(word: string): string {
  return `(?<![\\u0600-\\u06FF])${word}(?![\\u0600-\\u06FF])`;
}

function country(name: string, latin: string, urdu: string[] = []): [string, RegExp] {
  const parts = [`\\b(${latin})\\b`, ...urdu.map(ur)];
  return [name, new RegExp(parts.join('|'), 'i')];
}

/** Destination countries people ask about. Pakistan is left out: it is where they are, not where they want to go. */
const COUNTRIES: Array<[string, RegExp]> = [
  country('Saudi Arabia', 'saudi|saudia|ksa|riyadh|jeddah|dammam|makkah|madinah|madina', ['سعودی', 'سعودیہ', 'سعودیہ عرب']),
  country('UAE', 'uae|u\\.a\\.e|dubai|abu ?dhabi|sharjah|ajman|emirates|emarat|imarat', ['دبئی', 'امارات']),
  country('Qatar', 'qatar|doha', ['قطر']),
  country('Oman', 'oman|muscat', ['عمان']),
  country('Kuwait', 'kuwait', ['کویت']),
  country('Bahrain', 'bahrain', ['بحرین']),
  country('Iraq', 'iraq|baghdad|erbil|basra', ['عراق']),
  country('Jordan', 'jordan'),
  country('Russia', 'russia|rusia|roos|moscow', ['روس']),
  country('Belarus', 'belarus'),
  country('Japan', 'japan', ['جاپان']),
  country('South Korea', 'korea|south korea', ['کوریا']),
  country('China', 'china', ['چین']),
  country('Malaysia', 'malaysia', ['ملائیشیا']),
  country('Singapore', 'singapore'),
  country('Brunei', 'brunei'),
  country('Turkey', 'turkey|turkiye|türkiye', ['ترکی']),
  country('Azerbaijan', 'azerbaijan|baku'),
  country('Georgia', 'georgia'),
  country('Armenia', 'armenia'),
  country('Kazakhstan', 'kazakhstan'),
  country('Uzbekistan', 'uzbekistan'),
  country('Poland', 'poland', ['پولینڈ']),
  country('Romania', 'romania', ['رومانیہ']),
  country('Serbia', 'serbia'),
  country('Croatia', 'croatia'),
  country('Hungary', 'hungary'),
  country('Czech Republic', 'czech'),
  country('Slovakia', 'slovakia'),
  country('Bulgaria', 'bulgaria'),
  country('Lithuania', 'lithuania'),
  country('Latvia', 'latvia'),
  country('Albania', 'albania'),
  country('Montenegro', 'montenegro'),
  country('Bosnia', 'bosnia'),
  country('Cyprus', 'cyprus'),
  country('Malta', 'malta'),
  country('Greece', 'greece', ['یونان']),
  country('Italy', 'italy', ['اٹلی']),
  country('Portugal', 'portugal'),
  country('Spain', 'spain'),
  country('France', 'france'),
  country('Germany', 'germany', ['جرمنی']),
  country('Netherlands', 'netherlands|holland'),
  country('Belgium', 'belgium'),
  country('Austria', 'austria'),
  country('Switzerland', 'switzerland'),
  country('Sweden', 'sweden'),
  country('Norway', 'norway'),
  country('Finland', 'finland'),
  country('Denmark', 'denmark'),
  // Not bare "uk": some people type it for "ok".
  country('UK', 'u\\.k\\.?|united kingdom|england|britain|london', ['انگلینڈ', 'برطانیہ']),
  country('Ireland', 'ireland'),
  country('Canada', 'canada', ['کینیڈا']),
  country('USA', 'usa|u\\.s\\.a|america|united states', ['امریکہ']),
  country('Australia', 'australia', ['آسٹریلیا']),
  country('New Zealand', 'new zealand'),
  country('Libya', 'libya'),
  country('Maldives', 'maldives'),
  country('Mauritius', 'mauritius'),
  country('Thailand', 'thailand'),
  country('Taiwan', 'taiwan'),
  country('Hong Kong', 'hong ?kong'),
  country('Europe', 'europe|schengen', ['یورپ']),
];

/** The destination countries named in the text, once each, in list order. */
export function countriesMentioned(text: string): string[] {
  const t = String(text || '');
  return COUNTRIES.filter(([, re]) => re.test(t)).map(([name]) => name);
}

/** "5 years", "3 saal", "2 yrs" — but not an age ("25 years old", "umar 25 saal"). */
const YEARS_RE = /(\d{1,2}(?:\.\d)?)\s*\+?\s*(years?|yrs?|saal|sal|baras|سال)(?![a-z])/gi;

export function experienceMentioned(text: string): string[] {
  const t = String(text || '');
  const found: string[] = [];
  for (const m of t.matchAll(YEARS_RE)) {
    const at = m.index ?? 0;
    const before = t.slice(Math.max(0, at - 12), at);
    const after = t.slice(at + m[0].length, at + m[0].length + 12);
    if (/\b(age|aged|umar|umr|عمر)\b/i.test(before) || /^\s*(old|ki umar|ka hoon|ki hoon)\b/i.test(after)) continue;
    const unit = /سال/.test(m[2]) ? 'سال' : /^s/i.test(m[2]) || /^b/i.test(m[2]) ? 'saal' : 'years';
    const label = `${m[1]} ${unit}`;
    if (!found.includes(label)) found.push(label);
  }
  return found;
}

/** The reply asks which country they want. */
export const ASKS_COUNTRY_RE =
  /\b(which|what) (country|countries|destination)\b|\bcountry (do|would) you (prefer|like|want)|\bpreferred (country|destination)\s*\?|\bwhere would you like to work\b|\bkis (mulk|country|mulkon)\b|\bkaun ?s(a|i|e) (mulk|country)\b|کس ملک|کون سا ملک|کون سے ملک/i;

/** The reply asks how many years of experience they have. */
export const ASKS_EXPERIENCE_RE =
  /\bhow many years\b|\b(share|tell|send|mention)[^.?\n]{0,30}years of experience\b|\byears of experience\s*\?|\bkitne (saal|sal)\b|\bkitna (experience|tajurba|tajruba)\b|\b(experience|tajurba|tajruba) kitna\b|کتنے سال|کتنا تجربہ/i;

export interface ToldInChat {
  countries: string[];
  experience: string[];
}

export function toldInChat(customerText: string): ToldInChat {
  return { countries: countriesMentioned(customerText), experience: experienceMentioned(customerText) };
}

/** The line shown to the model, or null when the customer has not said either yet. */
export function toldInChatLine(told: ToldInChat): string | null {
  const parts: string[] = [];
  if (told.countries.length) parts.push(`country: ${told.countries.join(', ')}`);
  if (told.experience.length) parts.push(`experience: ${told.experience.join(', ')}`);
  return parts.length ? `${parts.join(' | ')} (from their own messages; never ask for these again)` : null;
}
