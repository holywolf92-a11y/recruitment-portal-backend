/**
 * The owner's contact routing (12 Dec 2026): which number, link or address answers which question.
 *
 * Everything that talks to customers on WhatsApp reads these values: the assistant's FACTS and
 * checks, the fixed hand-off lines and the old fallback reply.
 *
 * Numbers are written exactly as the owner gave them. Do not reformat them and do not "correct"
 * them: ...1386 (general) and ...1387 (CVs, the number this chat runs on) differ on purpose.
 *
 * Pure: no database, no network.
 */
import { SOCIAL_LINKS } from '../../config/socialLinks';
import type { ReplyLanguage } from './language';

/** Expenses, fees, costs and other office information. Calls Mon–Sat 9am–6pm. */
export const OFFICE_LANDLINE = '051-4927145-6';
/** Employers who need manpower for abroad. Employers only: never given to candidates. */
export const EMPLOYER_PHONE = '03303333335';
/** Saudi visa stamping, work visa processing, family visit. */
export const SAUDI_SERVICES_PHONE = '03451897011';
/** Where to send the CV on WhatsApp (this chat). */
export const CV_WHATSAPP = '03300491387';
/** Main WhatsApp / mobile: channel and general contact. */
export const MAIN_WHATSAPP = '03300491386';
export const CV_EMAIL = 'cv@falishamanpower.com';
export const WEBSITE = 'www.falishamanpower.com';
export const OFFICE_ADDRESS = 'Umer Farooq Plaza, Murree Road, Office No. 10, 11 & 12, Rawalpindi';
/** Only when they ask for directions or a map. */
export const OFFICE_DIRECTIONS = '1st floor, Chandni Chowk, near Meezan Bank';
export const OFFICE_MAP_URL = 'https://maps.app.goo.gl/bA7XTJzFKaRb9BgB8';
/** Vacancies: candidates only, never employers. */
export const VACANCY_CHANNEL_URL = SOCIAL_LINKS.whatsappChannel;

export const LICENCE_LINE = 'Licensed Overseas Employment Promoter, OEP Licence No. OEP/HRD/4035/RWP.';
export const TAGLINE = 'Connecting Pakistani Talent with International Opportunities.';

// ── Numbers exactly as given ─────────────────────────────────────────────────

/** Any spelling of one of our numbers ("+92 330 3333335", "0330-3333335") -> the owner's spelling. */
function spellings(nationalDigits: string, tail = ''): RegExp {
  return new RegExp(`(?<!\\d)(?:(?:\\+|00)?92[ \\-]*)?0?${nationalDigits.split('').join('[ \\-]*')}${tail}(?!\\d)`, 'g');
}

const KNOWN_NUMBERS: Array<[string, RegExp]> = [
  [OFFICE_LANDLINE, spellings('514927145', '(?: ?[\\-/] ?6|6)?')],
  [EMPLOYER_PHONE, spellings(EMPLOYER_PHONE.slice(1))],
  [SAUDI_SERVICES_PHONE, spellings(SAUDI_SERVICES_PHONE.slice(1))],
  [CV_WHATSAPP, spellings(CV_WHATSAPP.slice(1))],
  [MAIN_WHATSAPP, spellings(MAIN_WHATSAPP.slice(1))],
];
export const ROUTED_NUMBERS = KNOWN_NUMBERS.map(([n]) => n);

/** ۰-۹ and ٠-٩ -> 0-9. */
export function latinDigits(text: string): string {
  return String(text || '').replace(/[۰-۹٠-٩]/g, (d) => String((d.charCodeAt(0) & 0xf) % 10));
}

/** Rewrites every spelling of our own numbers to the owner's spelling. */
export function writeNumbersExactly(text: string): string {
  let out = latinDigits(text);
  for (const [exact, re] of KNOWN_NUMBERS) out = out.replace(re, exact);
  return out;
}

/**
 * Inside Urdu or Arabic text, phones show "051-4927145-6" back to front ("6-4927145-051").
 * An invisible left-to-right mark on both sides keeps the digits in order.
 */
const LTR_MARK = '‎';
export function keepNumberOrder(text: string): string {
  if (!/[؀-ۿ]/.test(text)) return text;
  return text.split(`${LTR_MARK}${OFFICE_LANDLINE}${LTR_MARK}`).join(OFFICE_LANDLINE).split(OFFICE_LANDLINE).join(`${LTR_MARK}${OFFICE_LANDLINE}${LTR_MARK}`);
}

// ── Ready-made answers (hand-off lines and the old fallback reply) ───────────

type Lang3 = 'roman_urdu' | 'urdu' | 'english';
const lang3 = (lang: ReplyLanguage): Lang3 => (lang === 'arabic' ? 'english' : lang);

export type Route =
  | 'fees' | 'office_info' | 'employer' | 'saudi_services' | 'cv_whatsapp' | 'cv_email' | 'general'
  | 'website' | 'address' | 'hours' | 'vacancies' | 'visit_visa' | 'outside_visa' | 'licence';

const HOURS: Record<Lang3, string> = {
  roman_urdu: 'Monday se Saturday, subah 9 se shaam 6 baje tak',
  english: 'Monday to Saturday, 9am to 6pm',
  urdu: 'پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک',
};

const ANSWERS: Record<Exclude<Route, 'fees' | 'office_info'>, Record<Lang3, string>> = {
  employer: {
    roman_urdu: `Bahar ke mulk ke liye workers chahiye hon to please ${EMPLOYER_PHONE} par rabta karein.`,
    english: `If you need manpower for abroad, please contact ${EMPLOYER_PHONE}.`,
    urdu: `بیرونِ ملک کے لیے ورکرز چاہیے ہوں تو براہ کرم ${EMPLOYER_PHONE} پر رابطہ کریں۔`,
  },
  saudi_services: {
    roman_urdu: `Saudi visa stamping, work visa processing aur family visit ke liye ${SAUDI_SERVICES_PHONE} par rabta karein.`,
    english: `For Saudi visa stamping, work visa processing and family visit, please contact ${SAUDI_SERVICES_PHONE}.`,
    urdu: `سعودی ویزا اسٹیمپنگ، ورک ویزا پراسیسنگ اور فیملی وزٹ کے لیے ${SAUDI_SERVICES_PHONE} پر رابطہ کریں۔`,
  },
  cv_whatsapp: {
    roman_urdu: `Aap apni CV yahin isi chat mein bhej dein (WhatsApp ${CV_WHATSAPP}).`,
    english: `Please send your CV right here in this chat (WhatsApp ${CV_WHATSAPP}).`,
    urdu: `آپ اپنی سی وی یہیں اسی چیٹ میں بھیج دیں (واٹس ایپ ${CV_WHATSAPP})۔`,
  },
  cv_email: {
    roman_urdu: `CV is email par bhej dein: ${CV_EMAIL}`,
    english: `Please email your CV to ${CV_EMAIL}`,
    urdu: `سی وی اس ای میل پر بھیج دیں: ${CV_EMAIL}`,
  },
  general: {
    roman_urdu: `Hamara WhatsApp / mobile number ${MAIN_WHATSAPP} hai.`,
    english: `Our WhatsApp / mobile number is ${MAIN_WHATSAPP}.`,
    urdu: `ہمارا واٹس ایپ / موبائل نمبر ${MAIN_WHATSAPP} ہے۔`,
  },
  website: {
    roman_urdu: `Hamari website: ${WEBSITE}`,
    english: `Our website: ${WEBSITE}`,
    urdu: `ہماری ویب سائٹ: ${WEBSITE}`,
  },
  address: {
    roman_urdu: `Hamara office yahan hai: ${OFFICE_ADDRESS}`,
    english: `Our office is at ${OFFICE_ADDRESS}`,
    urdu: `ہمارا دفتر یہاں ہے:\n${OFFICE_ADDRESS}`,
  },
  hours: {
    roman_urdu: `Office ${HOURS.roman_urdu} khula hota hai (Pakistan time). Sunday ko band hota hai.`,
    english: `Our office is open ${HOURS.english} (Pakistan time). It is closed on Sunday.`,
    urdu: `دفتر ${HOURS.urdu} کھلا ہوتا ہے (پاکستان کا وقت)۔ اتوار کو بند ہوتا ہے۔`,
  },
  vacancies: {
    roman_urdu: `Vacancies hamare WhatsApp channel par dekhein: ${VACANCY_CHANNEL_URL}`,
    english: `You can see our vacancies on our WhatsApp channel: ${VACANCY_CHANNEL_URL}`,
    urdu: `ویکنسیز ہمارے واٹس ایپ چینل پر دیکھیں:\n${VACANCY_CHANNEL_URL}`,
  },
  visit_visa: {
    roman_urdu: 'Visit visa par kaam nahi kar sakte.',
    english: 'You cannot work on a visit visa.',
    urdu: 'وزٹ ویزا پر کام نہیں کر سکتے۔',
  },
  outside_visa: {
    roman_urdu: 'Jo visa hamare office ke bahar se liya gaya ho, hum use check nahi kar sakte. Please Protector office jayein.',
    english: 'We cannot check a visa taken outside our office. Please go to the Protector office.',
    urdu: 'جو ویزا ہمارے آفس کے باہر سے لیا گیا ہو، ہم اسے چیک نہیں کر سکتے۔ براہ کرم پروٹیکٹر آفس جائیں۔',
  },
  licence: {
    roman_urdu: `Falisha Manpower Enterprises: ${LICENCE_LINE}`,
    english: `Falisha Manpower Enterprises: ${LICENCE_LINE}`,
    urdu: `فلیشا مین پاور انٹرپرائزز:\n${LICENCE_LINE}`,
  },
};

const LANDLINE: Record<'fees' | 'office_info', Record<Lang3, string>> = {
  fees: {
    roman_urdu: `Fees aur kharche ki maloomat ke liye hamare office ke number ${OFFICE_LANDLINE} par call karein`,
    english: `For fees and expenses, please call our office on ${OFFICE_LANDLINE}`,
    urdu: `فیس اور اخراجات کی معلومات کے لیے ہمارے آفس کے نمبر ${OFFICE_LANDLINE} پر کال کریں`,
  },
  office_info: {
    roman_urdu: `Office ki maloomat ke liye ${OFFICE_LANDLINE} par call karein`,
    english: `For office information, please call ${OFFICE_LANDLINE}`,
    urdu: `آفس کی معلومات کے لیے ${OFFICE_LANDLINE} پر کال کریں`,
  },
};

/** One routing answer in the customer's language. `withHours: false` when the hours follow in another line. */
export function routeAnswer(route: Route, lang: ReplyLanguage, opts: { withHours?: boolean } = {}): string {
  const l = lang3(lang);
  if (route === 'fees' || route === 'office_info') {
    const hours = opts.withHours === false ? '' : ` (${HOURS[l]})`;
    return keepNumberOrder(`${LANDLINE[route][l]}${hours}${l === 'urdu' ? '۔' : '.'}`);
  }
  return ANSWERS[route][l];
}

/** "Say it like this", in the three languages, for the assistant's FACTS: same wording as the fallback. */
export function answerExamples(route: Route): string {
  const [en, roman, urdu] = (['english', 'roman_urdu', 'urdu'] as const).map((l) => routeAnswer(route, l).split(LTR_MARK).join(''));
  return `Say it like: "${en}" | "${roman}" | "${urdu}"`;
}

/** The customer asks about fees, charges or costs. */
export const ASKS_FEES_RE = /\b(fees?|charges?|costs?|price|prices|pricing|rates?|commission|expenses?|kharch\w*)\b|فیس|خرچ|چارجز|کمیشن/i;

// ── "Is there a vacancy?" ────────────────────────────────────────────────────

const VACANCY_PATTERNS: RegExp[] = [
  /\bchannel\b[^.?!\n]{0,15}\blink\b|\blink\b[^.?!\n]{0,20}\bchannel\b|چینل[^؟۔\n]{0,10}لنک/i,
  /\bvacanc(y|ies)\b|\bopenings?\b|\bjobs? (list|updates?)\b|\bjobs? ki list\b/i,
  /\b(any|current|new|latest|available|open|more|other|have|is there|are there|looking for|look for|search(ing)? for|need|want|find|get|give me|show me|tell me|apply for)\b[^.?!\n]{0,40}\b(jobs?|positions?|employment)\b/i,
  /\b(want|like|need|looking|wish)\b[^.?!\n]{0,10}\bto work (in|abroad|overseas|as)\b/i,
  /\b(jobs?|naukri|nokri|naukriyan)\b[^.?!\n]{0,40}\b(hai|hain|he|hy|chahiye|chahye|chaiye|chahie|chahiay|mil|milegi|milay|milengi|available|dekh\w*|batain|batao|bata)\b/i,
  /\b(koi|kya|kia|konsi|kaunsi|nayi|nai)\b[^.?!\n]{0,30}\b(jobs?|naukri|nokri)\b/i,
  /\b(kaam|kam)\b[^.?!\n]{0,20}\b(chahiye|chahye|chaiye|chahie|milega|mil)\b/i,
  /(نوکری|نوکریاں|جاب|جابز|ویکنسی|ویکنسیز|ملازمت|آسامی|آسامیاں)[^؟۔\n]{0,40}(ہے|ہیں|چاہیے|چاہئے|چاہیئے|دستیاب|مل|بتا)/,
  /وظيفة|وظائف|فرص(ة)? عمل|[أا]بحث عن عمل|شواغر/,
];
const NOT_WANTED = /\b(nahi|nahin|nhi|don'?t|do not|not|no longer)\b[^.?!\n]{0,15}\b(chahiye|chahye|chaiye|chahie|want|need|looking)\b|نہیں چاہ/i;

/** The customer asks for a job, for vacancies or for the channel link ("koi job hai?", "any vacancies?", "نوکری چاہیے"). */
export function asksForVacancies(text: string): boolean {
  return String(text || '')
    .split(/\n/)
    .some((line) => !NOT_WANTED.test(line) && VACANCY_PATTERNS.some((re) => re.test(line)));
}

/**
 * Owner, 12 Dec 2026: everyone looking for a job gets the channel link.
 *   'asked' - they ask for a job, vacancies or the link: send it, also when it was sent earlier
 *             (not twice within our last three messages, unless they ask for the link itself)
 *   'first' - not sent in this chat yet: send it as soon as it is clear they want a job
 */
export type ChannelLinkDue = 'asked' | 'first';

export function channelLinkDue(burstText: string, outbound: string[]): ChannelLinkDue | null {
  const sentIn = (messages: string[]) => messages.some((m) => m.includes(VACANCY_CHANNEL_URL));
  if (asksForVacancies(burstText)) return sentIn(outbound.slice(-3)) && !/\blink\b|لنک/i.test(burstText) ? null : 'asked';
  return sentIn(outbound) ? null : 'first';
}
