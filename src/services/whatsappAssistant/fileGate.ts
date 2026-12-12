/**
 * File gate (owner's flow, 12 Dec 2026): files are checked by code before the AI writes anything.
 *
 *   photo                              -> T_REJECT_IMAGE   (the CV reader cannot read photos)
 *   voice note                         -> T_VOICE_NOTE     (please type it)
 *   not a PDF or Word file, or damaged -> T_REJECT_FORMAT
 *   PDF or Word, 2 or more pages       -> T_FILE_RECEIVED
 *   second file, one page              -> T_COMBINE_ONE_FILE (asked once per chat)
 *   first file, one page               -> T_CHECK_PASSPORT
 *
 * Pages come before "earlier file": a properly combined file must be accepted, also as the second
 * one. Only for people looking for a job; employers, agencies and partners send other documents,
 * and after a staff message the chat follows what staff asked for.
 *
 * Words sent together with the file go to the AI, which gets the gate's answer as an instruction.
 *
 * Pure: no database, no network (fileGateMedia.ts downloads).
 */
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import { ageAdvice, ageStated } from './ageRules';
import { ASKS_FEES_RE, asksForVacancies, channelLinkDue, routeAnswer, VACANCY_CHANNEL_URL } from './contactRouting';
import type { ReplyLanguage } from './language';
import { fileAckText, type FileKind } from './messages';
import { countriesMentioned } from './toldInChat';

export type GateTemplate =
  | 'T_REJECT_IMAGE'
  | 'T_REJECT_FORMAT'
  | 'T_VOICE_NOTE'
  | 'T_COMBINE_ONE_FILE'
  | 'T_CHECK_PASSPORT'
  | 'T_FILE_RECEIVED'
  | 'T_DOCUMENT_RECEIVED'
  | 'T_ASK_FILE';

export interface GateFile {
  kind: FileKind;
  /** False when the content is not what the name says (a photo called cv.pdf, a damaged file). */
  opens: boolean;
  /** Null when it cannot be told. */
  pages: number | null;
}

// ── What the file really is ──────────────────────────────────────────────────

const startsWith = (b: Buffer, bytes: number[]) => bytes.every((x, i) => b[i] === x);

/** By content. The CV reader needs "%PDF-" at the very start, so that is the test here too. */
export function realFileType(b: Buffer): 'pdf' | 'word' | null {
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (b.subarray(0, 5).toString('latin1') === '{\\rtf') return 'word'; // what some programs save as .doc
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0])) return 'word'; // .doc
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04]) && b.includes('word/')) return 'word'; // .docx
  return null;
}

/** Pages of a PDF, also when the page list is inside compressed object streams. Null when unknown. */
export function pdfPageCount(b: Buffer): number | null {
  const raw = b.toString('latin1');
  let text = raw;
  const stream = /\/Type\s*\/ObjStm\b[^]{0,300}?stream\r?\n/g;
  for (let m = stream.exec(raw), n = 0; m && n < 2000; m = stream.exec(raw), n++) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    try {
      text += `\n${zlib.inflateSync(b.subarray(start, end), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('latin1')}`;
    } catch {
      // Encrypted or not deflated: the count stays unknown.
    }
  }
  const pages = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  // A file that was edited and saved again still holds its old pages; its own total does not.
  let total = 0;
  for (const m of text.matchAll(/\/Type\s*\/Pages\b/g)) {
    const dict = text.slice(text.lastIndexOf('<<', m.index), text.indexOf('>>', m.index));
    total = Math.max(total, Number(/\/Count\s+(\d+)/.exec(dict)?.[1] ?? 0));
  }
  return (total && pages ? Math.min(total, pages) : total || pages) || null;
}

/** Word stores its page count in the file; other programs often leave it out or write 1. */
function docxPageCount(b: Buffer): number | null {
  try {
    const xml = new AdmZip(b).readAsText('docProps/app.xml');
    const pages = Number(/<Pages>(\d+)<\/Pages>/.exec(xml)?.[1]);
    return pages >= 2 ? pages : null;
  } catch {
    return null;
  }
}

/** `content` null = it could not be downloaded: trust the name, the CV reader checks it again. */
export function inspectFile(kind: FileKind, content: Buffer | null): GateFile {
  if (kind !== 'pdf' && kind !== 'word') return { kind, opens: false, pages: null };
  if (!content) return { kind, opens: true, pages: null };
  const real = realFileType(content);
  // A PDF renamed to .doc is read; a Word file renamed to .pdf is not.
  const opens = kind === 'pdf' ? real === 'pdf' : real !== null;
  const pages = real === 'pdf' ? pdfPageCount(content) : real === 'word' ? docxPageCount(content) : null;
  return { kind, opens, pages };
}

// ── The fixed answers ────────────────────────────────────────────────────────

type Lang3 = 'roman_urdu' | 'urdu' | 'english';
const lang3 = (l: ReplyLanguage): Lang3 => (l === 'arabic' ? 'english' : l);

const TEXT: Record<Exclude<GateTemplate, 'T_VOICE_NOTE'>, Record<Lang3, string>> = {
  T_REJECT_IMAGE: {
    roman_urdu: 'Shukriya, photo mil gayi hai, lekin photo se CV ya passport nahi parha ja sakta. Please apni CV aur passport ek hi PDF ya Word file mein bhej dein. Koi aur baat hai to yahan likh dein.',
    english: "Thank you, we have received your photo, but we can't read a CV or passport from a photo. Please send your CV and passport together in one PDF or Word file. If it is about something else, please write it here.",
    urdu: 'شکریہ، تصویر مل گئی ہے، لیکن تصویر سے سی وی یا پاسپورٹ نہیں پڑھا جا سکتا۔ براہ کرم اپنی سی وی اور پاسپورٹ ایک ہی پی ڈی ایف یا ورڈ فائل میں بھیج دیں۔ کوئی اور بات ہے تو یہاں لکھ دیں۔',
  },
  T_REJECT_FORMAT: {
    roman_urdu: 'Shukriya, lekin sirf PDF ya Word (doc, docx) file hi chalti hai, ye file nahi khul sakti. Please apni CV aur passport ek hi PDF ya Word file mein bhej dein.',
    english: "Thank you, but we can only open PDF and Word (doc, docx) files, not this one. Please send your CV and passport together in one PDF or Word file.",
    urdu: 'شکریہ، لیکن صرف پی ڈی ایف یا ورڈ (doc, docx) فائل کھل سکتی ہے، یہ فائل نہیں۔ براہ کرم اپنی سی وی اور پاسپورٹ ایک ہی پی ڈی ایف یا ورڈ فائل میں بھیج دیں۔',
  },
  T_COMBINE_ONE_FILE: {
    roman_urdu: 'Shukriya, file mil gayi hai ✅ Please CV aur passport alag alag nahi, ek hi PDF ya Word file mein bhej dein (har shakhs ki apni ek file).',
    english: 'Thank you, we have received your file ✅ Please send the CV and passport together in one PDF or Word file, not separately (one file for each person).',
    urdu: 'شکریہ، فائل مل گئی ہے ✅ براہ کرم سی وی اور پاسپورٹ الگ الگ نہیں، ایک ہی پی ڈی ایف یا ورڈ فائل میں بھیج دیں (ہر شخص کی اپنی ایک فائل)۔',
  },
  T_CHECK_PASSPORT: {
    roman_urdu: 'Shukriya, aapki file mil gayi hai ✅ Agar is mein CV aur passport dono nahi hain, to please dono ek hi PDF ya Word file mein bhej dein.',
    english: 'Thank you, we have received your file ✅ If it does not have both your CV and your passport, please send both together in one PDF or Word file.',
    urdu: 'شکریہ، آپ کی فائل مل گئی ہے ✅ اگر اس میں سی وی اور پاسپورٹ دونوں نہیں ہیں تو براہ کرم دونوں ایک ہی پی ڈی ایف یا ورڈ فائل میں بھیج دیں۔',
  },
  T_FILE_RECEIVED: {
    roman_urdu: 'Shukriya, aapki file mil gayi hai ✅ Munasib job aane par aapko update karenge. Agar passport is file mein nahi hai, to CV aur passport ek hi file mein bhej dein.',
    english: "Thank you, we have received your file ✅ We'll update you when a suitable job comes up. If your passport is not in this file, please send your CV and passport together in one file.",
    urdu: 'شکریہ، آپ کی فائل مل گئی ہے ✅ مناسب نوکری آنے پر آپ کو اپڈیٹ کریں گے۔ اگر پاسپورٹ اس فائل میں نہیں ہے تو سی وی اور پاسپورٹ ایک ہی فائل میں بھیج دیں۔',
  },
  T_DOCUMENT_RECEIVED: {
    roman_urdu: 'Shukriya, aapka document mil gaya hai ✅ Team ise check karegi.',
    english: 'Thank you, we have received your document ✅ The team will check it.',
    urdu: 'شکریہ، آپ کا ڈاکیومنٹ مل گیا ہے ✅ ٹیم اسے چیک کرے گی۔',
  },
  T_ASK_FILE: {
    roman_urdu: 'Please apni CV aur passport ek hi PDF ya Word file mein yahin bhej dein.',
    english: 'Please send your CV and passport here together in one PDF or Word file.',
    urdu: 'براہ کرم اپنی سی وی اور پاسپورٹ ایک ہی پی ڈی ایف یا ورڈ فائل میں یہیں بھیج دیں۔',
  },
};

/** The CV is on file already, so ask only for this document in a format that can be read. */
const REJECT_IMAGE_CV_ON_FILE: Record<Lang3, string> = {
  roman_urdu: 'Shukriya, photo mil gayi hai, lekin photo se document nahi parha ja sakta. Please ye document PDF ya Word file mein bhej dein. Koi aur baat hai to yahan likh dein.',
  english: "Thank you, we have received your photo, but we can't read a document from a photo. Please send this document as a PDF or Word file. If it is about something else, please write it here.",
  urdu: 'شکریہ، تصویر مل گئی ہے، لیکن تصویر سے ڈاکیومنٹ نہیں پڑھا جا سکتا۔ براہ کرم یہ ڈاکیومنٹ پی ڈی ایف یا ورڈ فائل میں بھیج دیں۔ کوئی اور بات ہے تو یہاں لکھ دیں۔',
};

const ASK_COUNTRY: Record<Lang3, string> = {
  roman_urdu: 'Aap kis mulk mein job chahte hain?',
  english: 'Which country would you like to work in?',
  urdu: 'آپ کس ملک میں نوکری چاہتے ہیں؟',
};

const INTRO: Record<Lang3, string> = {
  roman_urdu: 'Main Ayesha, Falisha Manpower Enterprises se.',
  english: "I'm Ayesha from Falisha Manpower Enterprises.",
  urdu: 'میں عائشہ، فلیشا مین پاور انٹرپرائزز سے۔',
};

export function gateText(template: GateTemplate, lang: ReplyLanguage, opts: { cvOnFile?: boolean } = {}): string {
  if (template === 'T_VOICE_NOTE') return fileAckText('audio', lang);
  if (template === 'T_REJECT_IMAGE' && opts.cvOnFile) return REJECT_IMAGE_CV_ON_FILE[lang3(lang)];
  return TEXT[template][lang3(lang)];
}

export function withIntro(text: string, lang: ReplyLanguage, introduced: boolean): string {
  return introduced ? text : `${INTRO[lang3(lang)]} ${text}`;
}

// ── The decision ─────────────────────────────────────────────────────────────

/** The rule "one PDF or Word file, no photos, no typed CV" is for people looking for a job. */
export function oneFileRuleApplies(contactType: string | null, staffSpokeLast: boolean): boolean {
  return !staffSpokeLast && (contactType === null || ['unknown', 'job_seeker', 'candidate'].includes(contactType));
}

export function pickTemplate(files: GateFile[], o: { earlierFile: boolean; combineAsked: boolean; singleAsked: boolean; photoAsked: boolean; cvOnFile: boolean; passportOnFile: boolean }): GateTemplate | null {
  if (!files.length) return null;
  const good = files.filter((f) => f.opens);
  if (!good.length) {
    if (files.some((f) => f.kind === 'image')) return o.photoAsked ? 'T_DOCUMENT_RECEIVED' : 'T_REJECT_IMAGE';
    return files.every((f) => f.kind === 'audio') ? 'T_VOICE_NOTE' : 'T_REJECT_FORMAT';
  }
  // CV and passport are both here already: this is a medical report, a certificate...
  if (o.cvOnFile && o.passportOnFile) return 'T_DOCUMENT_RECEIVED';
  if (good.length === 1 && (good[0].pages ?? 0) >= 2) return 'T_FILE_RECEIVED';
  // We asked for just this one document as a PDF or Word file, and here it is.
  if (good.length === 1 && o.singleAsked) return 'T_DOCUMENT_RECEIVED';
  if (good.length > 1 || o.earlierFile) return o.combineAsked ? 'T_DOCUMENT_RECEIVED' : 'T_COMBINE_ONE_FILE';
  // The CV came another way (website, email), so this one page is probably the passport.
  return o.cvOnFile ? 'T_DOCUMENT_RECEIVED' : 'T_CHECK_PASSPORT';
}

const FILE_WORDS = /\b(cv|resume|bio ?data|passport|cnic|id ?card|documents?|file|pdf|word|photo|pic|picture|attached|attachment)\b|سی وی|پاسپورٹ|شناختی کارڈ|فائل|تصویر|ڈاکیومنٹ/i;
const GREETING_ONLY = /^(hi|hello|hey|aoa|salam|slm|assalam[ -]?o?[ -]?(a|u)?laikum|السلام علیکم|سلام|ji|g|sir|please|plz|ok|yes)[\s.!,]*$/i;
const QUESTION = /[?؟]|\b(kya|kia|kab|kahan|kitn[aei]|kaise|kese|kyun|kyu|konsi|kaunsi|how|when|where|what|why|which|can|is it)\b|کیا|کب|کہاں|کتن|کیسے|کیوں/i;

/** "ye meri cv hai", "passport", "please find my CV attached": nothing to answer besides the file. */
export function onlyAboutTheFile(texts: string[]): boolean {
  return texts.every((raw) => {
    const t = raw.trim();
    if (!t || GREETING_ONLY.test(t)) return true;
    return t.length <= 70 && FILE_WORDS.test(t) && !QUESTION.test(t) && !ASKS_FEES_RE.test(t) && !asksForVacancies(t) && !countriesMentioned(t).length;
  });
}

/** A photo can also be proof of a problem, a ticket or a receipt: then "send your CV" is the wrong answer. */
const ABOUT_A_PROBLEM = /\b(salary|salaries|tankhwah?|tankha|unpaid|saboot|suboot|proof|receipt|raseed|rasid|complain(t|ts)?|shikayat|fraud|dhoka|scam|masla|maslah|problem|ticket|visa|iqama|accident|injur(y|ed)|hospital|police|jail|madad|help)\b|تنخواہ|ثبوت|رسید|شکایت|دھوکہ|فراڈ|مسئلہ|ٹکٹ|ویزا|ویزہ|اقامہ|حادثہ|ہسپتال|پولیس|مدد/i;
const CV_WORD = /\b(cv|resume|bio ?data|passport)\b|سی وی|پاسپورٹ/i;

/** We (an earlier reply, or staff) asked for a photo: then a photo is right. */
function askedForPhoto(outbound: string[]): boolean {
  return outbound.some((m) => /photo|picture|tasveer|تصویر/i.test(m) && /\bbhej|send|بھیج/i.test(m) && !/pdf|پی ڈی ایف/i.test(m));
}

export interface GateInput {
  files: GateFile[];
  fileNames: string[];
  /** Everything the customer typed in this chat. */
  customerSaid: string;
  /** What the customer typed in the same burst (captions too). */
  texts: string[];
  /** A readable PDF or Word file came earlier in this chat. */
  earlierFile: boolean;
  /** Our earlier messages in this chat. */
  outbound: string[];
  documentsOnFile: string[];
  contactType: string | null;
  staffSpokeLast: boolean;
  language: ReplyLanguage;
  introduced: boolean;
  countryKnown: boolean;
}

export interface GateResult {
  template: GateTemplate;
  /** The fixed answer, without the introduction. */
  answer: string;
  /** True: send `reply` as it is. False: the AI answers the customer's words and includes the answer. */
  sendAsIs: boolean;
  reply: string;
  /** A person should open this file: the chat stays unread. */
  staffShouldLook: boolean;
}

/** An employer's or agency's paper ('Demand Letter.pdf'): no CV replies, no vacancies channel; staff open it. */
const BUSINESS_FILE = /demand|requirement|quotation|invoice|agreement|contract|compan(y|ies)|job ?(order|description)|power ?of ?attorney|\bpoa\b|vacanc|proposal/i;

export function looksLikeBusinessFile(fileName: string): boolean {
  return BUSINESS_FILE.test(fileName.replace(/[_-]+/g, ' '));
}

/** Whoever sends a CV is looking for a job and gets the channel link, unless their age is outside the limit. */
function channelLine(i: GateInput, template: GateTemplate): string {
  if (!['T_FILE_RECEIVED', 'T_CHECK_PASSPORT', 'T_COMBINE_ONE_FILE'].includes(template)) return '';
  const age = ageStated(i.customerSaid);
  if (age !== null && ageAdvice(age, countriesMentioned(i.customerSaid)).kind === 'outside') return '';
  return channelLinkDue(i.texts.join('\n'), i.outbound) ? `\n${routeAnswer('vacancies', i.language)}` : '';
}

export function runFileGate(i: GateInput): GateResult | null {
  if (!oneFileRuleApplies(i.contactType, i.staffSpokeLast) || i.fileNames.some(looksLikeBusinessFile)) return null;
  const onFile = (re: RegExp) => i.documentsOnFile.some((d) => re.test(d));
  const cvOnFile = onFile(/^cv$/i);
  const said = (texts: Record<Lang3, string>) => i.outbound.some((m) => Object.values(texts).some((t) => m.includes(t)));
  const template = pickTemplate(i.files, {
    earlierFile: i.earlierFile,
    combineAsked: said(TEXT.T_COMBINE_ONE_FILE),
    singleAsked: said(REJECT_IMAGE_CV_ON_FILE),
    photoAsked: askedForPhoto(i.outbound),
    cvOnFile,
    passportOnFile: onFile(/^passport$/i),
  });
  if (!template) return null;
  // Such a photo is left to the AI (help first) and to staff.
  const words = i.texts.join('\n');
  if ((template === 'T_REJECT_IMAGE' || template === 'T_REJECT_FORMAT') && ABOUT_A_PROBLEM.test(words) && !CV_WORD.test(words)) return null;
  let answer = gateText(template, i.language, { cvOnFile });
  if (template === 'T_FILE_RECEIVED' && !i.countryKnown) answer = `${answer} ${ASK_COUNTRY[lang3(i.language)]}`;
  answer += channelLine(i, template);
  return {
    template,
    answer,
    sendAsIs: onlyAboutTheFile(i.texts),
    reply: withIntro(answer, i.language, i.introduced),
    staffShouldLook: ['T_REJECT_IMAGE', 'T_REJECT_FORMAT', 'T_VOICE_NOTE', 'T_DOCUMENT_RECEIVED'].includes(template),
  };
}

// ── Output filter: the AI may not accept a photo or typed text instead of the file ───────────────

const PHOTO_WORD = /\b(photos?|pictures?|pics?|images?|tasveer(ein)?|snaps?)\b|تصویر|تصاویر|فوٹو/i;
const TAKES_IT = /\bbhej (dein|den|dain|dijiye|do|sakte|sakti)\b|\b(send|share|upload)\b|\bchal(e|ay) ?g[ia]\b|\b(works?|is fine|is ok|are fine|accepted|accept)\b|بھیج (دیں|دیجیے|سکتے)|چلے گی/i;
const NEGATED = /\b(nahi|nahin|nhi|not|can'?t|cannot|don'?t|never|instead)\b|نہیں|بجائے/i;
const NO_CV_NEEDED = /\b(without|bina|baghair|bagair) (a |your )?cv\b|\bcv na (ho|hone)\b[^.?!\n]{0,30}\b(bhi|koi baat nahi)\b|\bcv ke (baghair|bagair|bina)\b|سی وی (کے بغیر|نہ ہو تو بھی)/i;
const TYPED_CV = /\b(type|write|likh)\b[^.?!\n]{0,40}\b(cv|resume|details|tafseel(aat)?|maloomat|bio ?data)\b|\b(cv|details|tafseel(aat)?|maloomat|bio ?data)\b[^.?!\n]{0,30}\b(type|likh) ?(kar|ke|dein|den|do)?\b|(تفصیل|تفصیلات|معلومات)[^۔؟\n]{0,30}لکھ/i;

export function acceptsWithoutFile(reply: string): boolean {
  return reply.split(/(?<=[.!?۔؟])\s+|\n/).some((s) => {
    if (NO_CV_NEEDED.test(s)) return true;
    if (NEGATED.test(s)) return false;
    return (PHOTO_WORD.test(s) && TAKES_IT.test(s)) || TYPED_CV.test(s);
  });
}

/** A reply of ours that asked for the CV (and passport) file. */
export function asksForCvFile(reply: string): boolean {
  return /(\bcv\b|سی وی)/i.test(reply) && /(\bpdf\b|\bword\b|پی ڈی ایف|ورڈ)/i.test(reply) && /(\bbhej|\bsend\b|بھیج)/i.test(reply);
}

/** The customer is talking about the CV, the passport or how to send them. */
export function mentionsCvFile(text: string): boolean {
  return FILE_WORDS.test(text) || /\b(scan|bhej|bhejun|send|email|upload|apply|registration|register)\b|بھیج/i.test(text);
}

/** The AI answered the customer's words but left out the file, or the channel link that came with it. */
export function completeFileAnswer(reply: string, fileAnswer: string, lang: ReplyLanguage): string {
  if (!FILE_WORDS.test(reply) && !/\bvoice\b|وائس|آواز/i.test(reply)) return `${reply}\n${fileAnswer}`;
  if (fileAnswer.includes(VACANCY_CHANNEL_URL) && !reply.includes(VACANCY_CHANNEL_URL)) return `${reply}\n${routeAnswer('vacancies', lang)}`;
  return reply;
}
