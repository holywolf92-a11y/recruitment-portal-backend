/**
 * Language detection and office hours for WhatsApp replies. Plain code, no AI.
 *
 * Owner decisions (6 Dec 2026): the assistant speaks as a woman ("rahi hoon"); the office
 * is open 9am–6pm Monday to Saturday (Pakistan time) and closed on Sunday.
 */

export type ReplyLanguage = 'roman_urdu' | 'urdu' | 'english' | 'arabic';

const ROMAN_URDU =
  /\b(hai|hain|hoon|hun|kya|kia|ap|aap|apka|apki|apko|aapko|mujhe|muje|mjhe|chahiye|chahye|chaiye|chahie|bhai|ji|jee|nahi|nhi|nahin|kab|kahan|kidhar|kitni|kitna|kitne|mein|mai|ka|ki|ko|se|kar|kr|karna|karein|krna|hoga|hogi|tha|thi|wala|wali|salam|aoa|shukriya|meri|mera|mere|bata|batain|bataen|bhej|bhejo|lagenge|paise|kaam|naukri|nokri|theek|thik|acha|accha|kese|kaise|kesy|kyun|kyon|abhi|yahan|wahan|hum|tum|kon|kaun|ye|yeh|wo|woh|aur|lekin|phir|kuch|koi|sab|bohat|bahut|zaroor|haan|kyu|karo|dein|dain|lein|lain|dobara|dubara|bhejun|bhejoon|bhejna|bhejein|bhejen|bhejdo|karun|karoon|krun|chahta|chahti|chahte|sakta|sakti|sakte|raha|rahi|rahe|milega|milegi|lagega|lagegi|gaya|gayi|hua|hui|wapis|wapas|paisa|paison|saal|mahine|hafte|naam|pehle|baad|sahib|batao|btao|bta|jana|jaana|hy)\b/i;

// Words that show a message is really English (a bare name or place name is not).
const ENGLISH =
  /\b(the|a|an|is|are|am|was|were|be|i|i'm|im|me|my|you|your|we|our|us|they|it|this|that|please|pls|need|want|looking|have|has|had|do|does|did|can|could|will|would|should|what|when|where|how|why|which|who|for|with|and|or|but|to|of|in|on|at|from|about|job|jobs|work|working|thanks|thank|hello|hi|hey|dear|sir|madam|yes|no|not|any|send|sent|call|number|company|apply|applied|update|status|salary|experience|years?)\b/i;

const URDU_LETTERS = /[ٹڈڑںےۓہھگچپژک]/;

/** Language of one customer message; `previous` is used for very short messages ("ok", "?"). */
export function detectLanguage(text: string, previous?: ReplyLanguage | null): ReplyLanguage | null {
  const t = String(text || '').trim();
  if (!t) return previous ?? null;
  const arabicScript = (t.match(/[؀-ۿ]/g) || []).length;
  if (arabicScript > 3) return URDU_LETTERS.test(t) ? 'urdu' : 'arabic';
  if (ROMAN_URDU.test(t)) return 'roman_urdu';
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length >= 3 && ENGLISH.test(t)) return 'english';
  return previous ?? null;
}

/** When the customer has written nothing yet: Pakistani numbers get Roman Urdu, others English. */
export function languageForPhone(phone: string | null | undefined): ReplyLanguage {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.startsWith('92') || digits.startsWith('03') ? 'roman_urdu' : 'english';
}

/**
 * Best reply language for a conversation: the latest customer text that tells us something,
 * else a guess from the phone number.
 */
export function pickReplyLanguage(customerTextsOldestFirst: string[], phone?: string | null): ReplyLanguage {
  let lang: ReplyLanguage | null = null;
  for (const text of customerTextsOldestFirst) lang = detectLanguage(text, lang);
  return lang ?? languageForPhone(phone);
}

// ── Office hours ────────────────────────────────────────────────────────────

const OFFICE_OPEN_HOUR = 9;
const OFFICE_CLOSE_HOUR = 18;
const PAKISTAN_UTC_OFFSET_HOURS = 5; // Pakistan has no daylight saving time

export type NextOpening = 'today' | 'tomorrow' | 'monday';

export interface OfficeStatus {
  open: boolean;
  /** When the office opens next, if it is closed now. */
  next: NextOpening | null;
}

export function officeStatus(now: Date = new Date()): OfficeStatus {
  const pk = new Date(now.getTime() + PAKISTAN_UTC_OFFSET_HOURS * 3600_000);
  const day = pk.getUTCDay(); // 0 = Sunday
  const hour = pk.getUTCHours();
  if (day === 0) return { open: false, next: 'monday' };
  if (hour < OFFICE_OPEN_HOUR) return { open: false, next: 'today' };
  if (hour >= OFFICE_CLOSE_HOUR) return { open: false, next: day === 6 ? 'monday' : 'tomorrow' };
  return { open: true, next: null };
}

export const OFFICE_HOURS_EN = 'Monday to Saturday, 9am to 6pm (Pakistan time). Closed on Sunday.';
