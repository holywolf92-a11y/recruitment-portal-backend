/**
 * Fixed WhatsApp wording that code sends without an AI call: file acknowledgements,
 * hand-off notices and the line sent when the AI cannot answer.
 *
 * Rules (owner, 6 Dec 2026): the assistant speaks as a woman; no fee amounts (they depend
 * on the job category); employers → Raja Abid's direct line, everyone else → this chat.
 */
import { officeStatus, type OfficeStatus, type ReplyLanguage } from './language';
import { assistantMode } from './assistantMode';

export const EMPLOYER_CONTACT_PHONE = '+92 330 333 3335';
export const EMPLOYER_CONTACT_NAME = 'Raja Abid';
export const OFFICE_ADDRESS =
  'Office No. 10, 11 & 12, 1st Floor, Umer Farooq Plaza, Murree Road, Chandni Chowk, Rawalpindi, Pakistan (near Meezan Bank)';
export const OFFICE_MAP_URL = 'https://maps.app.goo.gl/bA7XTJzFKaRb9BgB8';

type Lang3 = 'roman_urdu' | 'urdu' | 'english';
function lang3(lang: ReplyLanguage): Lang3 {
  return lang === 'arabic' ? 'english' : lang;
}

// ── Files ───────────────────────────────────────────────────────────────────

export type FileKind = 'pdf' | 'word' | 'image' | 'audio' | 'video' | 'other';

export function fileKindOf(message: { message_type?: string | null; mime_type?: string | null; file_name?: string | null }): FileKind | null {
  const type = String(message.message_type || '').toLowerCase();
  const mime = String(message.mime_type || '').toLowerCase();
  const name = String(message.file_name || '').toLowerCase();
  if (type === 'sticker' || type === 'reaction') return null;
  if (type === 'audio' || type === 'voice' || mime.startsWith('audio/')) return 'audio';
  if (type === 'video' || mime.startsWith('video/')) return 'video';
  if (type === 'image' || mime.startsWith('image/')) return 'image';
  if (type === 'document' || mime) {
    if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (/\.(docx?|rtf|odt)$/.test(name) || /msword|wordprocessingml|rtf|opendocument\.text/.test(mime)) return 'word';
    if (mime.startsWith('image/')) return 'image';
    return 'other';
  }
  return null;
}

/** One file in a burst decides the wording, most useful first. */
const FILE_PRIORITY: FileKind[] = ['pdf', 'word', 'image', 'other', 'video', 'audio'];
export function mainFileKind(kinds: FileKind[]): FileKind | null {
  for (const k of FILE_PRIORITY) if (kinds.includes(k)) return k;
  return null;
}

const FILE_ACK: Record<FileKind, Record<Lang3, string>> = {
  pdf: {
    roman_urdu: 'Shukriya, aapki file mil gayi hai ✅ Agar ye aapki CV hai to hamara system ise abhi process kar raha hai.',
    english: 'Thank you, we have received your file ✅ If it is your CV, our system is processing it now.',
    urdu: 'شکریہ، آپ کی فائل مل گئی ہے ✅ اگر یہ آپ کی سی وی ہے تو ہمارا سسٹم اسے ابھی پراسیس کر رہا ہے۔',
  },
  word: {
    roman_urdu: 'Shukriya, aapki file mil gayi hai. Hamara system abhi sirf PDF wali CV khud parh sakta hai — agar ye aapki CV hai to please ise PDF bana kar bhej dein.',
    english: 'Thank you, we have received your file. Our system can only read CVs in PDF format for now — if this is your CV, please send it as a PDF.',
    urdu: 'شکریہ، آپ کی فائل مل گئی ہے۔ ہمارا سسٹم ابھی صرف پی ڈی ایف والی سی وی خود پڑھ سکتا ہے — اگر یہ آپ کی سی وی ہے تو براہ کرم اسے پی ڈی ایف بنا کر بھیج دیں۔',
  },
  image: {
    roman_urdu: 'Shukriya, aapki photo mil gayi hai. Agar ye aapki CV hai to please PDF file bhej dein, taa ke system ise khud parh sake.',
    english: 'Thank you, we have received your photo. If it is your CV, please send it as a PDF file so our system can read it.',
    urdu: 'شکریہ، آپ کی تصویر مل گئی ہے۔ اگر یہ آپ کی سی وی ہے تو براہ کرم پی ڈی ایف فائل بھیج دیں تاکہ سسٹم اسے خود پڑھ سکے۔',
  },
  other: {
    roman_urdu: 'Shukriya, aapki file mil gayi hai. Agar ye aapki CV hai to please PDF file bhej dein.',
    english: 'Thank you, we have received your file. If it is your CV, please send it as a PDF file.',
    urdu: 'شکریہ، آپ کی فائل مل گئی ہے۔ اگر یہ آپ کی سی وی ہے تو براہ کرم پی ڈی ایف فائل بھیج دیں۔',
  },
  video: {
    roman_urdu: 'Shukriya, aapki video mil gayi hai. Koi sawal ho to please yahan likh kar bhej dein.',
    english: 'Thank you, we have received your video. If you have a question, please type it here.',
    urdu: 'شکریہ، آپ کی ویڈیو مل گئی ہے۔ کوئی سوال ہو تو براہ کرم یہاں لکھ کر بھیج دیں۔',
  },
  audio: {
    roman_urdu: 'Shukriya, aapka voice message mil gaya hai. Main abhi voice message sun nahi sakti — please apna sawal likh kar bhej dein, main foran jawab dungi.',
    english: "Thank you for your voice message. I can't listen to voice messages yet — please type your question and I will reply right away.",
    urdu: 'شکریہ، آپ کا وائس میسج مل گیا ہے۔ میں ابھی وائس میسج سن نہیں سکتی — براہ کرم اپنا سوال لکھ کر بھیج دیں، میں فوراً جواب دوں گی۔',
  },
};

export function fileAckText(kind: FileKind, lang: ReplyLanguage): string {
  return FILE_ACK[kind][lang3(lang)];
}

// ── Hand-offs ───────────────────────────────────────────────────────────────

export type HandoffReason = 'asked_for_person' | 'fees' | 'employer_commercial' | 'ai_failed';

const HANDOFF: Record<HandoffReason, Record<Lang3, string>> = {
  asked_for_person: {
    roman_urdu: 'Ji zaroor. Main aapki baat Falisha team tak pohancha rahi hoon — wo isi chat mein aapko jawab denge.',
    english: "Of course. I've passed your message to the Falisha team — they will reply to you in this chat.",
    urdu: 'جی ضرور۔ میں آپ کی بات فلیشا ٹیم تک پہنچا رہی ہوں — وہ اسی چیٹ میں آپ کو جواب دیں گے۔',
  },
  fees: {
    roman_urdu: 'Fees job ki category par depend karti hai, is liye sahi amount hamari team hi bata sakti hai. Main aapka sawal team ko de rahi hoon — wo isi chat mein jawab denge.',
    english: "Fees depend on the job category, so only our team can confirm the exact amount. I've passed your question to the team — they will reply in this chat.",
    urdu: 'فیس جاب کی کیٹیگری پر منحصر ہے، اس لیے صحیح رقم ہماری ٹیم ہی بتا سکتی ہے۔ میں آپ کا سوال ٹیم کو دے رہی ہوں — وہ اسی چیٹ میں جواب دیں گے۔',
  },
  employer_commercial: {
    roman_urdu: `Hamare charges job category aur aapki requirement par depend karte hain, is liye hamari business team aapko sahi terms batayegi — wo isi chat mein jawab denge. Aap ${EMPLOYER_CONTACT_NAME} sahib se seedha ${EMPLOYER_CONTACT_PHONE} par bhi baat kar sakte hain.`,
    english: `Our charges depend on the job category and your requirement, so our business team will confirm the exact terms — they will reply in this chat. You can also call ${EMPLOYER_CONTACT_NAME} directly on ${EMPLOYER_CONTACT_PHONE}.`,
    urdu: `ہمارے چارجز جاب کیٹیگری اور آپ کی ضرورت پر منحصر ہیں، اس لیے ہماری بزنس ٹیم آپ کو صحیح شرائط بتائے گی — وہ اسی چیٹ میں جواب دیں گے۔ آپ ${EMPLOYER_CONTACT_NAME} صاحب سے براہ راست ${EMPLOYER_CONTACT_PHONE} پر بھی بات کر سکتے ہیں۔`,
  },
  ai_failed: {
    roman_urdu: 'Maazrat, is waqt main aapke sawal ka jawab nahi de pa rahi. Main ise team ko de rahi hoon — wo isi chat mein jawab denge.',
    english: "Sorry, I can't answer your question right now. I've passed it to the team — they will reply in this chat.",
    urdu: 'معذرت، اس وقت میں آپ کے سوال کا جواب نہیں دے پا رہی۔ میں اسے ٹیم کو دے رہی ہوں — وہ اسی چیٹ میں جواب دیں گے۔',
  },
};

/**
 * Live assistant mode (owner, 7 Dec 2026): staff rarely reply, so never say that someone will
 * reply or talk to them; only that it was passed on to the office.
 */
const HANDOFF_LIVE: Record<HandoffReason, Record<Lang3, string>> = {
  asked_for_person: {
    roman_urdu: 'Ji zaroor. Maine aapki baat Falisha office tak pohancha di hai. Is dauran agar aap kuch poochna chahein to main yahin hoon.',
    english: "Of course. I've passed your message on to the Falisha office. In the meantime, I'm here if you'd like to ask anything.",
    urdu: 'جی ضرور۔ میں نے آپ کی بات فلیشا آفس تک پہنچا دی ہے۔ اس دوران اگر آپ کچھ پوچھنا چاہیں تو میں یہیں ہوں۔',
  },
  fees: {
    roman_urdu: 'Fees job ki category par depend karti hai, is liye sahi amount office hi confirm karta hai. Maine aapka sawal office tak pohancha diya hai.',
    english: "Fees depend on the job category, so only the office can confirm the exact amount. I've passed your question on to the office.",
    urdu: 'فیس جاب کی کیٹیگری پر منحصر ہے، اس لیے صحیح رقم آفس ہی کنفرم کرتا ہے۔ میں نے آپ کا سوال آفس تک پہنچا دیا ہے۔',
  },
  employer_commercial: {
    roman_urdu: `Hamare charges job category aur aapki requirement par depend karte hain. Sahi terms ke liye aap ${EMPLOYER_CONTACT_NAME} sahib se seedha ${EMPLOYER_CONTACT_PHONE} par baat kar sakte hain.`,
    english: `Our charges depend on the job category and your requirement. For exact terms, please call ${EMPLOYER_CONTACT_NAME} directly on ${EMPLOYER_CONTACT_PHONE}.`,
    urdu: `ہمارے چارجز جاب کیٹیگری اور آپ کی ضرورت پر منحصر ہیں۔ صحیح شرائط کے لیے آپ ${EMPLOYER_CONTACT_NAME} صاحب سے براہ راست ${EMPLOYER_CONTACT_PHONE} پر بات کر سکتے ہیں۔`,
  },
  ai_failed: {
    roman_urdu: 'Maazrat, is waqt main aapke sawal ka jawab nahi de pa rahi. Maine ise office tak pohancha diya hai.',
    english: "Sorry, I can't answer your question right now. I've passed it on to the office.",
    urdu: 'معذرت، اس وقت میں آپ کے سوال کا جواب نہیں دے پا رہی۔ میں نے اسے آفس تک پہنچا دیا ہے۔',
  },
};

const CLOSED_NOTE: Record<Lang3, Record<'today' | 'tomorrow' | 'monday', string>> = {
  roman_urdu: {
    today: 'Abhi office band hai — team aaj subah 9 baje ke baad jawab degi. (Office: Monday se Saturday, subah 9 se shaam 6 baje tak)',
    tomorrow: 'Abhi office band hai — team kal subah jawab degi. (Office: Monday se Saturday, subah 9 se shaam 6 baje tak)',
    monday: 'Abhi office band hai — team Monday subah jawab degi. (Office: Monday se Saturday, subah 9 se shaam 6 baje tak)',
  },
  english: {
    today: 'Our office is closed right now — the team will reply after 9am today. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
    tomorrow: 'Our office is closed right now — the team will reply tomorrow morning. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
    monday: 'Our office is closed right now — the team will reply on Monday morning. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
  },
  urdu: {
    today: 'ابھی دفتر بند ہے — ٹیم آج صبح 9 بجے کے بعد جواب دے گی۔ (دفتر: پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
    tomorrow: 'ابھی دفتر بند ہے — ٹیم کل صبح جواب دے گی۔ (دفتر: پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
    monday: 'ابھی دفتر بند ہے — ٹیم پیر کی صبح جواب دے گی۔ (دفتر: پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
  },
};

const OPENS_NOTE: Record<Lang3, Record<'today' | 'tomorrow' | 'monday', string>> = {
  roman_urdu: {
    today: 'Abhi office band hai; office aaj subah 9 baje khulega. (Monday se Saturday, subah 9 se shaam 6 baje tak)',
    tomorrow: 'Abhi office band hai; office kal subah 9 baje khulega. (Monday se Saturday, subah 9 se shaam 6 baje tak)',
    monday: 'Abhi office band hai; office Monday subah 9 baje khulega. (Monday se Saturday, subah 9 se shaam 6 baje tak)',
  },
  english: {
    today: 'Our office is closed right now and opens at 9am today. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
    tomorrow: 'Our office is closed right now and opens tomorrow at 9am. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
    monday: 'Our office is closed right now and opens on Monday at 9am. (Office hours: Monday to Saturday, 9am to 6pm Pakistan time)',
  },
  urdu: {
    today: 'ابھی دفتر بند ہے؛ دفتر آج صبح 9 بجے کھلے گا۔ (پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
    tomorrow: 'ابھی دفتر بند ہے؛ دفتر کل صبح 9 بجے کھلے گا۔ (پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
    monday: 'ابھی دفتر بند ہے؛ دفتر پیر کی صبح 9 بجے کھلے گا۔ (پیر تا ہفتہ، صبح 9 سے شام 6 بجے تک)',
  },
};

const PASSED_ON: Record<Lang3, string> = HANDOFF_LIVE.asked_for_person;

/**
 * Live assistant mode: "asked for a person" without promising that or when the team replies
 * (owner decision, 6 Dec 2026: staff rarely reply, so the chat stays with the assistant).
 */
export function passedOnNoticeText(lang: ReplyLanguage, status: OfficeStatus = officeStatus()): string {
  const opens = officeOpensNote(lang, status);
  return opens ? `${PASSED_ON[lang3(lang)]}\n${opens}` : PASSED_ON[lang3(lang)];
}

/** "The office is closed and opens …" (no promise of a reply), or null when the office is open. */
export function officeOpensNote(lang: ReplyLanguage, status: OfficeStatus = officeStatus()): string | null {
  return status.open || !status.next ? null : OPENS_NOTE[lang3(lang)][status.next];
}

/** "The office is closed — the team replies …" line, or null when the office is open. */
export function officeClosedNote(lang: ReplyLanguage, status: OfficeStatus = officeStatus()): string | null {
  return status.open || !status.next ? null : CLOSED_NOTE[lang3(lang)][status.next];
}

/**
 * Hand-off notice, plus the office hours if it is closed. Live assistant mode: "passed on to the
 * office" only; otherwise (old bot) the team is said to reply here.
 */
export function handoffNoticeText(reason: HandoffReason, lang: ReplyLanguage, status: OfficeStatus = officeStatus()): string {
  const l = lang3(lang);
  if (assistantMode() === 'live') {
    const opens = status.open || !status.next ? null : OPENS_NOTE[l][status.next];
    return opens ? `${HANDOFF_LIVE[reason][l]}\n\n${opens}` : HANDOFF_LIVE[reason][l];
  }
  const main = HANDOFF[reason][l];
  return status.open || !status.next ? main : `${main}\n\n${CLOSED_NOTE[l][status.next]}`;
}
