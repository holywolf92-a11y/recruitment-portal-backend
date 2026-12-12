/**
 * The owner's routing answers without an AI call, for the old fallback reply (whatsappAIService).
 * It runs when the assistant cannot produce a reply, so it must give the same answers:
 * same numbers, same link, same age and visa rules (contactRouting.ts, ageRules.ts).
 *
 * Only clear questions are matched; anything else returns null and the fallback carries on.
 * Fees questions are not here: they already have their own intent (handoffNoticeText 'fees').
 *
 * Pure: no database, no network.
 */
import { ASKS_AGE_LIMIT_RE, ageAdviceForTurn, ageLimitText } from './ageRules';
import { routeAnswer, type Route } from './contactRouting';
import { countriesMentioned } from './toldInChat';
import type { ReplyLanguage } from './language';

const VISA = /\bvisas?\b|\bvize\b|ویزا|ویزے/i;
const WORK = /\b(work|job|jobs|kaam|kam|naukri|nokri)\b|کام|نوکری|جاب/i;
const WHERE = /\b(where|kahan|kahaan|kidhar|kis (number|no|nmbr|address|email|pe|par)|which (number|address|email)|how (do|can|should|to)|kaise|kese|kesy)\b|کہاں|کس نمبر|کیسے|کدھر/i;

/** Whose visa is it, and is it real: "kisi aur agent se visa liya hai, check kar dein". */
const OTHER_AGENT = /\b(agent|kisi aur|kis[iy] (dusre|doosre)|dusr[ae]|doosr[ae]|another|other|someone else|outside|bahar se)\b|ایجنٹ|کسی اور|دوسرے|باہر سے/i;
const CHECK_IT = /\b(check|verify|verification|confirm|real|fake|genuine|original|asli|nakli|naqli|jali|sahi|valid)\b|چیک|اصلی|نقلی|جعلی|تصدیق/i;
const IS_IT_REAL = /\b(real|fake|genuine|original|asli|nakli|naqli|jali)\b|اصلی|نقلی|جعلی/i;

const STAMPING_OR_FAMILY = /\bstamp(ing|ed)?\b|\bfamily (visit|visa)\b|اسٹیمپ|سٹیمپ|اسٹامپ|فیملی (وزٹ|ویزا|ویزہ)/i;
/** "How many days for stamping?", "has my visa been stamped?": not a question about whom to contact. */
const TIME_OR_STATUS = /\b(how (many|long)|when|days?|weeks?|kab|kitne (din|hafte)|din|status|update|hua|hui|ho (gaya|gayi|chuka))\b|کتنے دن|کب|ہو گیا/i;
const VISA_PROCESSING = /\b(visa|permit) (process|processing)\b|ویزا (پراسیس|پروسیس)/i;

const CV = /\b(cv|c\.v|resume|biodata|bio data)\b|سی وی/i;
const EMAIL = /\be-?mail\b|\bgmail\b|ای میل/i;
const SITE = /\bweb ?site\b|\bsite link\b|ویب سائٹ/i;
const OFFICE = /\b(office|daftar|dafter)\b|آفس|دفتر/i;
const HOURS = /\b(timings?|hours|office time|open|close|closed|khul\w*|band)\b|اوقات|ٹائمنگ|کھل|بند/i;
const PLACE = /\b(address|location|pata|map)\b|\b(office|daftar)\b[^.?!\n]{0,20}\b(kahan|kahaan|kidhar|where)\b|\bwhere\b[^.?!\n]{0,20}\boffice\b|\bkahan\b[^.?!\n]{0,20}\boffice\b|پتہ|ایڈریس|(آفس|دفتر)[^۔؟\n]{0,20}(کہاں|کدھر)/i;
const NUMBER = /\b(contact|phone|mobile|whats ?app|cell|landline)\s*(number|no|num|nmbr|details?)\b|\b(your|aap ?ka|apka|office|falisha)\b[^.?!\n]{0,20}\b(number|nmbr|contact)\b|\bcontact details?\b|(فون|موبائل|واٹس ایپ|رابطہ)[^۔؟\n]{0,10}نمبر|آپ کا نمبر/i;
const LANDLINE = /\blandline\b|\bptcl\b|\b(office|daftar)\b[^.?!\n]{0,12}\b(phone|number|nmbr)\b|لینڈ لائن|(آفس|دفتر)[^۔؟\n]{0,10}نمبر/i;
const LICENCE = /\b(licen[cs]e|licen[cs]ed|registered company|oep)\b[^.?!\n]{0,30}\b(your|aap|ap|falisha|company|number|no|hai)\b|\b(your|aap ?ka|apka|falisha)\b[^.?!\n]{0,30}\b(licen[cs]e|oep|registered|registration number)\b|لائسنس/i;

/** The routing answer for a clear question, or null. `customerSaid`: the customer's words so far. */
export function routedReplyFor(text: string, role: string | null, lang: ReplyLanguage, customerSaid = text): string | null {
  const t = String(text || '');
  const employer = role === 'employer';
  const say = (route: Route) => routeAnswer(route, lang);
  const number = () => (!NUMBER.test(t) && !LANDLINE.test(t) ? null : say(employer ? 'employer' : LANDLINE.test(t) ? 'office_info' : 'general'));

  if (VISA.test(t) && ((OTHER_AGENT.test(t) && CHECK_IT.test(t)) || IS_IT_REAL.test(t))) return say('outside_visa');
  if (/\bvisit\b|\btourist\b|وزٹ/i.test(t) && WORK.test(t) && !/\bwork (visa|permit)\b/i.test(t)) return say('visit_visa');

  if (!employer) {
    const age = ageAdviceForTurn(t, customerSaid);
    if (age && age.kind !== 'inside') return ageLimitText(age.limits, lang);
    if (ASKS_AGE_LIMIT_RE.test(t)) {
      const countries = countriesMentioned(t);
      if (countries.length && countries.every((c) => c === 'Saudi Arabia')) return ageLimitText(['saudi'], lang);
      return ageLimitText(countries.length && !countries.includes('Saudi Arabia') ? ['other'] : ['other', 'saudi'], lang);
    }
  }

  const countries = countriesMentioned(t);
  const saudiOrUnnamed = !countries.length || countries.includes('Saudi Arabia');
  if (STAMPING_OR_FAMILY.test(t) && !TIME_OR_STATUS.test(t)) return say(saudiOrUnnamed ? 'saudi_services' : 'office_info');
  if (VISA_PROCESSING.test(t) && !TIME_OR_STATUS.test(t) && countries.includes('Saudi Arabia')) return say('saudi_services');

  if (CV.test(t) && EMAIL.test(t) && !employer) return say('cv_email');
  if (CV.test(t) && WHERE.test(t) && !employer) return say('cv_whatsapp');
  if (SITE.test(t)) return say('website');
  if (LICENCE.test(t)) return say('licence');

  if (PLACE.test(t) || (OFFICE.test(t) && HOURS.test(t)) || /\b(office )?timings?\b/i.test(t)) {
    return [PLACE.test(t) ? say('address') : null, HOURS.test(t) ? say('hours') : null, number()].filter(Boolean).join('\n') || null;
  }
  const numberAnswer = number();
  if (numberAnswer) return numberAnswer;
  if (EMAIL.test(t) && /\b(your|aap|ap|apka|kya|what)\b|آپ/i.test(t) && !employer) return say('cv_email');
  return null;
}
