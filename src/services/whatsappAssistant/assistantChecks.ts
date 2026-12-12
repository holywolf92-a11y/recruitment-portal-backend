/**
 * Checks code runs on every assistant reply before anything is sent or saved
 * (proposal section 15, "Checks code runs on every reply"). The AI proposes, code decides.
 *
 * Pure functions: no database, no network. Tested offline.
 */
import { canonicalPhone } from './phone';
import { detectLanguage, type ReplyLanguage } from './language';
import type { AssistantAction, AssistantContactType, AssistantOutput } from './replySchema';
import { ASKS_COUNTRY_RE, ASKS_EXPERIENCE_RE, toldInChat } from './toldInChat';
import { acceptsWithoutFile, asksForCvFile } from './fileGate';
import { ASKS_AGE_RE, ageLimitText, statesLimits, type AgeAdvice } from './ageRules';
import {
  ASKS_FEES_RE,
  EMPLOYER_PHONE,
  keepNumberOrder,
  OFFICE_LANDLINE,
  ROUTED_NUMBERS,
  VACANCY_CHANNEL_URL,
  type ChannelLinkDue,
  writeNumbersExactly,
} from './contactRouting';

export const MAX_REPLY_CHARS = 700;
export const MAX_JOB_LIST_CHARS = 1000;
const ALLOWED_LINK_HOSTS = ['falishamanpower.com', 'falishajobs.com'];

// ── Money ────────────────────────────────────────────────────────────────────

const CURRENCY = String.raw`(?:rs\.?|pkr|rupees?|rupay|rupaye|rupe|sar|riyals?|aed|dirhams?|dhs|qar|kwd|omr|bhd|usd|dollars?|euros?|eur|€|£|\$)`;
const MAGNITUDE = String.raw`(?:hazar|hazaar|hzar|lakh|lac|lakhs|crore|k)\b`;
const MONEY_RE = new RegExp(String.raw`${CURRENCY}\s*\d[\d,.]*|\d[\d,.]*\s*(?:${CURRENCY}|${MAGNITUDE})`, 'gi');

/** Amounts in the reply that are not in FACTS or the customer's own messages. */
export function moneyMentions(reply: string, allowedText: string): string[] {
  const allowedDigits = new Set((allowedText.match(/\d[\d,.]*/g) || []).map((n) => n.replace(/[^\d]/g, '')).filter(Boolean));
  return (reply.match(MONEY_RE) || []).filter((m) => {
    const digits = m.replace(/[^\d]/g, '');
    return !digits || !allowedDigits.has(digits);
  });
}

// ── Links and phone numbers ──────────────────────────────────────────────────

const URL_RE = /\bhttps?:\/\/[^\s<>()]+|\bwww\.[^\s<>()]+/gi;
const PHONE_RE = /\+?\d[\d\s-]{8,}\d/g;

function cleanUrl(url: string): string {
  return url.replace(/[.,;:!?*_]+$/, '');
}

function hostOf(url: string): string {
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function urlsIn(text: string): string[] {
  return (String(text || '').match(URL_RE) || []).map(cleanUrl);
}

export function phonesIn(text: string): string[] {
  return (String(text || '').match(PHONE_RE) || []).map((p) => p.trim()).filter((p) => p.replace(/\D/g, '').length >= 10);
}

/** Removes links that are not ours (and not in FACTS) and phone numbers that are not in FACTS. */
export function stripDisallowedLinksAndNumbers(reply: string, factsTextValue: string): { reply: string; removed: string[] } {
  const removed: string[] = [];
  const factUrls = new Set(urlsIn(factsTextValue));
  const factPhones = new Set(phonesIn(factsTextValue).map(canonicalPhone));
  let out = reply;
  for (const url of urlsIn(reply)) {
    const host = hostOf(url);
    const ours = ALLOWED_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    if (!ours && !factUrls.has(url)) {
      out = out.split(url).join('');
      removed.push(url);
    }
  }
  // Our own numbers step aside first: "051-4927145-6 9am" must not be read as one long unknown number.
  const ours = ROUTED_NUMBERS.filter((n) => factPhones.has(canonicalPhone(n)));
  ours.forEach((n, i) => (out = out.split(n).join(`\uE000${String.fromCharCode(0xe010 + i)}`)));
  for (const phone of phonesIn(out)) {
    if (!factPhones.has(canonicalPhone(phone))) {
      out = out.split(phone).join('');
      removed.push(phone);
    }
  }
  ours.forEach((n, i) => (out = out.split(`\uE000${String.fromCharCode(0xe010 + i)}`).join(n)));
  if (removed.length) out = out.replace(/[ \t]+([.,:;!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/:\s*$/gm, '').trim();
  return { reply: out, removed };
}

// ── Internal words ───────────────────────────────────────────────────────────

const INTERNAL_WORDS = /\b(FACTS|CONTACT CARD|MODULE|SUMMARY|OFFICE NOW|REPLY LANGUAGE|ALREADY SENT|INTRODUCED|VACANCIES|THE CUSTOMER'S AGE|CHANNEL LINK|STAFF ALREADY TOLD|FILE JUST SENT|FILE ALREADY ASKED FOR|JOBS \(open|status_text|next_document|fields_to_save|contact_type|type_source|note_for_staff|summary_update)\b/;

export function internalWords(reply: string, factLabels: string[] = []): string[] {
  const found: string[] = [];
  const m = reply.match(INTERNAL_WORDS);
  if (m) found.push(m[1]);
  for (const label of factLabels) if (label.length >= 6 && reply.includes(`[${label}]`)) found.push(label);
  return found;
}

// ── Closings ─────────────────────────────────────────────────────────────────

const CLOSING_RE =
  /^(ok+|okay|okey|k|kk|thanks?|thank you|thank u|thx|ty|shukriya|shukria|shukrya|jazakallah|jazak allah|jazakallah khair|theek hai|thik hai|theek|thik|ji|jee|g|done|acha|accha|achha|alright|fine|ok shukriya|ok thanks|ok ji|👍|🙏|❤️|👌|✅)[\s.!🙏👍❤️👌]*$/iu;

export function isClosingMessage(text: string): boolean {
  const t = String(text || '').trim();
  return Boolean(t) && CLOSING_RE.test(t);
}

// ── Actions ──────────────────────────────────────────────────────────────────

export interface CardFacts {
  name?: string | null;
  trade?: string | null;
  companyName?: string | null;
  hasEmployerRecord?: boolean;
  hasPartnerRecord?: boolean;
  jobsAvailable?: boolean;
}

export interface ActionResult {
  action: AssistantAction;
  status: 'ok' | 'skipped';
  reason?: string;
}

/**
 * Save actions code adds itself when the details are there, whatever the model proposed
 * (section 14: save as soon as the company / trade with quantity, agency name, or name and
 * trade are known). `type` is the contact type after this reply.
 */
export function impliedActions(output: AssistantOutput, type: string | null, card: CardFacts): AssistantAction[] {
  const f = output.fields_to_save;
  const out: AssistantAction[] = [];
  if (type === 'employer' && (f.company_name || (f.roles || []).some((r) => r.trade && r.quantity))) out.push('save_employer_lead');
  if (type === 'agency' && f.agency_name) out.push('save_agency_lead');
  if (type === 'job_seeker' && (f.full_name || card.name) && (f.trade || card.trade)) out.push('save_candidate');
  return out.filter((a) => !output.actions.includes(a));
}

/** Whether each proposed action has what it needs (section 15). Nothing runs here. */
export function checkActions(output: AssistantOutput, card: CardFacts): ActionResult[] {
  const f = output.fields_to_save;
  const name = f.full_name || card.name;
  const trade = f.trade || card.trade;
  const uniq = [...new Set(output.actions)];
  return uniq.map((action): ActionResult => {
    switch (action) {
      case 'save_candidate':
        return name && trade ? { action, status: 'ok' } : { action, status: 'skipped', reason: 'needs name and trade' };
      case 'save_employer_lead': {
        const roleWithQty = (f.roles || []).some((r) => r.trade && r.quantity);
        return f.company_name || card.companyName || roleWithQty ? { action, status: 'ok' } : { action, status: 'skipped', reason: 'needs company or a trade with quantity' };
      }
      case 'save_agency_lead':
        return f.agency_name ? { action, status: 'ok' } : { action, status: 'skipped', reason: 'needs agency name' };
      case 'send_portal_link':
        return card.hasPartnerRecord || card.hasEmployerRecord ? { action, status: 'ok' } : { action, status: 'skipped', reason: 'needs a partner or employer record' };
      case 'send_job_matches':
        return card.jobsAvailable && trade ? { action, status: 'ok' } : { action, status: 'skipped', reason: card.jobsAvailable ? 'needs trade' : 'no job listings feed yet' };
      default:
        return { action, status: 'skipped', reason: 'unknown action' };
    }
  });
}

/**
 * The reply describes itself as an AI / bot / virtual assistant. Job titles such as "Office
 * Assistant" must not match, and Roman Urdu "bot" means "very", so bare "bot"/"assistant" are not used.
 */
// Arabic "مساعد" alone is not used: "مساعدتكم" means "helping you". Only the assistant phrases count.
export const SELF_AI_RE = /\b(AI|A\.I\.)\b|\b(chat ?bot|robot|virtual assistant|digital assistant)\b|artificial intelligence|\b(assistant|assistent|bot) hoon\b|اے آئی|روبوٹ|ورچوئل|اسسٹنٹ ہوں|ذكاء اصطناعي|مساعدة? (افتراضي|افتراضية|ذكي|ذكية|آلي|آلية|رقمي|رقمية)|روبوت/i;
/** The customer asks whether they are talking to a person or a machine. */
export const ASKED_BOT_RE = /\b(bot|robot|AI|computer|machine|automatic|auto ?reply|real person|human|insaan|insan|asli|zinda|banda ho|banda hai|aadmi)\b|روبوٹ|انسان|کمپیوٹر|روبوت|إنسان|انسان حقيقي|شخص حقيقي|بوت/i;
/** The reply says staff will step in, talk, call or reply. */
export const TEAM_WILL_TALK_RE = /\b(team|staff|officer|colleague|office|consultant)\b[^.\n]{0,40}\b(step in|will (call|contact|reply|respond|talk|get back|confirm|let you know)|baat kar(e|en|ein)? ?(ga|gi|ge)\b|rabta kar(e|en|ein)? ?(ga|gi|ge)\b|call kar(e|en|ein)? ?(ga|gi|ge)\b|confirm kar(e|en|ein)? ?(ga|gi|ge)\b|bata(ye|e|y)?(n|in)? ?(ga|gi|ge)\b|jawab de(n|in)? ?(ga|gi|ge)\b|madad kar sakti hai|madad ke liye (available|dastiyab))/i;
/**
 * The reply tells the customer there is no job, opening or matching listing. Owner, 7 Dec 2026:
 * never say that; say their details are noted and we will update them, and ask for the CV.
 * ("No job is guaranteed" and "koi job guarantee nahi" must not match.)
 */
export const NO_JOB_RE = /\b(do(n'?t| not)|does(n'?t| not)|currently) have (any |a )?(matching |suitable |current |open )?(jobs?|listings?|openings?|vacanc(y|ies)|positions?)\b|\bno (matching |suitable |current |open |available )?(jobs?|listings?|openings?|vacanc(y|ies)|positions?) (available|right now|at the moment|currently|for|in|here|that match)|\bthere (are|is) no (matching |suitable |current |open )?(jobs?|listings?|openings?|vacanc(y|ies)|positions?)\b|\bnothing (available|matching|that matches)|\b(are|is) not (currently )?hiring|\bkoi (bhi )?((matching|munasib|suitable|open) )?(job|jobs|naukri|opening|vacancy)( (is waqt|filhal|abhi|abhi tak))?( (available|mojood|maujood|listed|open))? (nahi|nahin)\b|\babhi (koi )?(job|jobs|naukri|opening|vacancy) (nahi|available nahi)|\b(jobs?|vacanc(y|ies)|openings?) (abhi )?(available|mojood|maujood) nahi|کوئی (جاب|نوکری|ویکنسی) (ابھی )?(نہیں|دستیاب نہیں|موجود نہیں)/i;

/** A worker reports unpaid wages or a passport kept by the company: staff must always be alerted. */
const WAGES_OR_PASSPORT_HELD = /\b(salary|salaries|tankhwah?|tankha|wages?)\b[^.?!\n]{0,30}\b(nahi|nahin|nhi|ni) (mili|mil rahi|di|diya|de rah[aei]|aa?yi)\b|\b(not|never|haven'?t|hasn'?t|isn'?t|aren'?t|didn'?t)\b[^.?!\n]{0,15}\b(paid|pay|paying|received?|given?)\b[^.?!\n]{0,25}\b(salary|salaries|wages?|months?)\b|\bunpaid (salary|salaries|wages?)\b|\bpassport\b[^.?!\n]{0,25}\b(rakh liya|rakha hua|chh?een|le liya|taken|confiscated)\b|\b(taken|took|kept|keeping|holding|confiscated) my passport\b|تنخواہ[^۔؟\n]{0,30}نہیں (دی|ملی|دے|مل)|پاسپورٹ[^۔؟\n]{0,25}(رکھ لیا|چھین|لے لیا|ضبط)/i;
const COMPANY_WORD = /\b(company|kafeel|kafil|employer|boss|sponsor|factory)\b|کمپنی|کفیل/i;

export function workerInTrouble(burstText: string, customerSaid: string): boolean {
  return WAGES_OR_PASSPORT_HELD.test(burstText) && (COMPANY_WORD.test(burstText) || toldInChat(customerSaid).countries.length > 0);
}

/** "Mere paas ye maloomat nahi hai", "I don't have that detail". */
export const SAYS_NO_INFO_RE = /\b(maloomat|malumat|details?|tafseel(aat)?|information|info|mere paas)\b[^.?!\n]{0,45}\b(nahi|nahin|nhi)\b|\b(do(n'?t| not)|can(no|')?t) (currently |yet )?(have|see|find)\b[^.?!\n]{0,45}\b(detail|details|information|info|location|place|address|date|time|that|this|it)\b|(معلومات|تفصیل|تفصیلات|میرے پاس)[^۔؟\n]{0,45}نہیں/i;

// ── All checks for one draft ─────────────────────────────────────────────────

export interface CheckInput {
  output: AssistantOutput;
  targetLanguage: ReplyLanguage;
  /** The customer's messages in this burst (joined). */
  burstText: string;
  /** Customer messages + FACTS: amounts here may be repeated. */
  allowedMoneyText: string;
  factsText: string;
  factLabels: string[];
  alreadySent: string[];
  /** Everything the customer wrote in this chat (and the card's country): what must not be asked again. */
  customerSaid?: string;
  /** Contact type on the card; final when it comes from a record or staff. */
  cardType?: AssistantContactType | null;
  cardTypeFinal?: boolean;
  /** Age the customer stated against the limits, when it matters in this turn. */
  age?: AgeAdvice | null;
  /** CV and passport must come in one PDF or Word file (people looking for a job, fileGate.ts). */
  oneFileRule?: boolean;
  /** We asked for that file before, and this message is not about it. */
  fileAsked?: boolean;
  /** The WhatsApp channel link is due for a job seeker (contactRouting.channelLinkDue). */
  channelLink?: ChannelLinkDue | null;
  /** What staff wrote in this chat. */
  staffTold?: string[];
}

export interface CheckResult {
  /** Problems worth one more try from the model. */
  regenerate: string[];
  /** Everything that fired, for the decision log. */
  fired: string[];
  /** Reply after code fixes (links/numbers removed, buttons trimmed). */
  reply: string;
  buttons: string[];
  money: string[];
  /** Routing the owner requires and the reply leaves out; code adds it if the retry does too. */
  missing: 'vacancies' | 'employer' | 'age_limit' | null;
}

const CV_WORD_RE = /\b(cv|resume)\b|سی وی/i;
const CHANNEL_WORD_RE = /\b(vacanc(y|ies)|openings?|jobs?|channel|naukri)\b|ویکنسی|آسامی|نوکری|چینل|جاب/i;

/** Removes a link or number and the punctuation left around it. */
function takeOut(text: string, what: string): string {
  return text.split(what).join('').replace(/[ \t]+([.,:;!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/:\s*$/gm, '').trim();
}

export function checkDraft(input: CheckInput): CheckResult {
  const { output } = input;
  const fired: string[] = [];
  const regenerate: string[] = [];

  let reply = String(output.reply || '').trim();
  const closing = isClosingMessage(input.burstText);

  // The rules below are written with a straight apostrophe ("don't"); the model often writes a curly one.
  reply = reply.replace(/[\u2018\u2019]/g, "'");

  // WhatsApp bold is *text*; Markdown **text** would show the extra stars.
  if (/\*\*[^*\n]+\*\*/.test(reply)) {
    reply = reply.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
    fired.push('markdown_bold_fixed');
  }

  if (!reply) {
    if (!(closing && !output.handoff.needed)) {
      fired.push('empty_reply');
      regenerate.push('The reply was empty, but the customer is not just closing the conversation. Write a reply.');
    } else {
      fired.push('closing_no_reply');
    }
  }

  const money = moneyMentions(reply, input.allowedMoneyText);
  if (money.length) {
    fired.push('money');
    regenerate.push(`The reply states an amount (${money.join(', ')}). Never state fees, costs or amounts; for fees give the office landline ${OFFICE_LANDLINE} (Monday to Saturday, 9am to 6pm).`);
  }

  const internal = internalWords(reply, input.factLabels);
  if (internal.length) {
    fired.push('internal_words');
    regenerate.push(`The reply contains internal words (${internal.join(', ')}). Write it as a normal WhatsApp message without them.`);
  }

  // Owner, 7 Dec 2026: she is Ayesha; no "AI assistant" line and no "the team can step in".
  // Only when the customer sincerely asks "bot or human?" may she say she is a virtual assistant.
  const askedWhatSheIs = ASKED_BOT_RE.test(input.burstText);
  if (!askedWhatSheIs && SELF_AI_RE.test(reply)) {
    fired.push('ai_self_mention');
    regenerate.push('Do not call yourself an AI, a bot or an assistant. You are Ayesha from Falisha Manpower Enterprises.');
  }
  if (TEAM_WILL_TALK_RE.test(reply)) {
    fired.push('team_will_talk');
    regenerate.push('Do not say that a team member or the office will step in, confirm, tell, talk to, call or reply to them. If you handed over, only say you have passed it on to the office.');
  }
  // Owner, 7 Dec 2026: never ask again what the customer already said in this chat.
  // Two or more countries named may be a real choice, so only one named country counts.
  const told = toldInChat(input.customerSaid ?? input.burstText);
  if (told.countries.length === 1 && ASKS_COUNTRY_RE.test(reply)) {
    fired.push('reasked_country');
    regenerate.push(`The customer already told you the country (${told.countries[0]}). Do not ask for it again: use it and ask for the next missing detail.`);
  }
  if (told.experience.length && ASKS_EXPERIENCE_RE.test(reply)) {
    fired.push('reasked_experience');
    regenerate.push(`The customer already told you their experience (${told.experience.join(', ')}). Do not ask for it again: use it and ask for the next missing detail.`);
  }
  if (input.fileAsked && asksForCvFile(reply)) {
    fired.push('reasked_file');
    regenerate.push('You already asked for the CV and passport file in this chat. Do not ask for it again: only answer or confirm what the customer just wrote.');
  }
  if (input.staffTold?.length && SAYS_NO_INFO_RE.test(reply)) {
    fired.push('no_info_but_staff_wrote');
    regenerate.push(`You said you do not have this, but staff already told this customer: ${input.staffTold.map((t) => `"${t}"`).join(' | ')} They ask now: "${input.burstText.slice(0, 200)}" Compare the two. (a) The very thing they ask (when, what time, where, which document) is in the staff message: give it, leave out the sentence about what you do not have, no hand-off. (b) They ask about something else, such as what to bring when staff only gave the date and place: return the same reply with the same hand-off, and do not repeat the staff details.`);
  }
  if (NO_JOB_RE.test(reply)) {
    fired.push('said_no_job');
    regenerate.push('Never tell the customer there is no job, opening or matching listing. Say their details are noted and we will update them when a suitable job comes up, then ask for the next missing detail (the CV if they have not sent it).');
  }

  // Owner, 12 Dec 2026: contact routing. Numbers exactly as given; the employer number for employers
  // only; the vacancies channel for candidates only.
  const exact = writeNumbersExactly(reply);
  if (exact !== reply) {
    fired.push('number_format_fixed');
    reply = exact;
  }
  const proposedType = output.contact_type === 'unknown' ? input.cardType ?? null : output.contact_type;
  const type = input.cardTypeFinal ? input.cardType ?? null : proposedType;
  const wantsWorkers = output.intent === 'employer_requirement';
  // A registered candidate who now wants to hire for their own company is an employer for this question.
  const mayHaveEmployerNumber = type === 'employer' || (wantsWorkers && type !== 'agency' && type !== 'partner');
  if (!mayHaveEmployerNumber && reply.includes(EMPLOYER_PHONE)) {
    fired.push('employer_number_to_others');
    regenerate.push(`The number ${EMPLOYER_PHONE} is for employers only and this person is not an employer. Remove it; give the contact from FACTS that fits their question.`);
    reply = takeOut(reply, EMPLOYER_PHONE);
  }
  if (type === 'employer' && reply.includes(VACANCY_CHANNEL_URL)) {
    fired.push('channel_to_employer');
    regenerate.push('The WhatsApp channel link is for job seekers only. Do not send it to an employer.');
    reply = takeOut(reply, VACANCY_CHANNEL_URL);
  }
  // "Please send your CV here: <channel link>": nobody can send a CV to the channel.
  if (reply.includes(VACANCY_CHANNEL_URL) && reply.split(/(?<=[.!?\u06D4\u061F])\s+|\n/).some((s) => s.includes(VACANCY_CHANNEL_URL) && CV_WORD_RE.test(s) && !CHANNEL_WORD_RE.test(s.replace(VACANCY_CHANNEL_URL, '')))) {
    fired.push('channel_as_cv_place');
    regenerate.push('The channel link shows vacancies; a CV cannot be sent there. Put the link in its own sentence about vacancies, and ask for the CV here in this chat.');
    reply = takeOut(reply, VACANCY_CHANNEL_URL);
  }
  let missing: CheckResult['missing'] = null;
  const sentBefore = (contact: string) =>
    input.alreadySent.some((s) => s === contact || (/^\d/.test(contact) && canonicalPhone(s) === canonicalPhone(contact)));
  if (reply && type === 'employer' && wantsWorkers && !reply.includes(EMPLOYER_PHONE) && !sentBefore(EMPLOYER_PHONE)) {
    missing = 'employer';
    regenerate.push(`This is an employer who needs workers. Give them the employer number ${EMPLOYER_PHONE} in this reply.`);
  }
  if (reply && type === 'employer' && ASKS_FEES_RE.test(input.burstText) && reply.includes(OFFICE_LANDLINE) && !reply.includes(EMPLOYER_PHONE)) {
    fired.push('landline_to_employer');
    missing = 'employer';
    regenerate.push(`An employer asking about charges gets the employer number ${EMPLOYER_PHONE}, not the office landline. Set handoff (reason "employer_commercial").`);
  }
  const jobSeeker = type === null || type === 'unknown' || type === 'job_seeker' || type === 'candidate';
  // Someone outside the age limit for the country is told the limit, not sent to the vacancies.
  if (reply && jobSeeker && input.channelLink && input.age?.kind !== 'outside' && output.intent === 'job_search' && !reply.includes(VACANCY_CHANNEL_URL)) {
    missing = 'vacancies';
    regenerate.push(`This person is looking for a job. Send them the WhatsApp channel link ${VACANCY_CHANNEL_URL} in this reply, with one short line, and keep the rest of your reply.`);
  }

  // Owner's output filter: no photos, separate files or typed text instead of the CV file.
  const forHire = type === 'employer' || type === 'agency' || type === 'partner' || type === 'other' || wantsWorkers;
  if (input.oneFileRule && !forHire && acceptsWithoutFile(reply)) {
    fired.push('accepts_without_file');
    regenerate.push('Never ask for or accept a photo, or typed details, in place of the CV file. CV and passport come together in one PDF or Word file.');
  }

  // Owner, 12 Dec 2026: never ask for the age; state the limit only when the stated age is outside it.
  if (ASKS_AGE_RE.test(reply)) {
    fired.push('asked_age');
    regenerate.push('Never ask for their age: the CV shows it. Leave that question out.');
  }
  if (reply && input.age && input.age.kind !== 'inside' && !statesLimits(reply, input.age.limits)) {
    missing = 'age_limit';
    regenerate.push(`They said they are ${input.age.age}. Tell them the visa age limit politely: "${ageLimitText(input.age.limits, input.targetLanguage)}"`);
  }
  if (missing) fired.push(`missing_${missing}`);

  const links = stripDisallowedLinksAndNumbers(reply, input.factsText);
  if (links.removed.length) {
    fired.push('removed_links_or_numbers');
    reply = links.reply;
  }

  const repeated = urlsIn(reply).filter((u) => input.alreadySent.includes(u) && !(u === VACANCY_CHANNEL_URL && input.channelLink));
  if (repeated.length && !/\b(link|website|site|web|number|nmbr|no\.|dobara|again|phir se|bhej|send)\b/i.test(input.burstText)) {
    fired.push('repeated_link');
  }

  const limit = urlsIn(reply).length >= 2 ? MAX_JOB_LIST_CHARS : MAX_REPLY_CHARS;
  if (reply.length > limit) {
    fired.push('too_long');
    regenerate.push(`The reply is ${reply.length} characters. Keep it under ${limit} characters: 1-3 short lines.`);
  }

  if (reply) {
    const replyLang = detectLanguage(reply);
    const target = input.targetLanguage;
    const mismatch =
      replyLang !== null &&
      replyLang !== target &&
      // Greetings like "Walaikum assalam" in an English reply are fine.
      !(target === 'english' && replyLang === 'roman_urdu' && !/\b(hai|hain|hoon|aap|mein|kya|nahi|karein|dein)\b/i.test(reply));
    if (mismatch) {
      fired.push(`language_${replyLang}_not_${target}`);
      regenerate.push(`The reply must be in ${target.replace('_', ' ')}, the customer's language.`);
    }
  }

  reply = keepNumberOrder(reply);

  let buttons = (output.buttons || []).map((b) => String(b).trim()).filter(Boolean);
  if (buttons.length > 3 || buttons.some((b) => b.length > 20)) {
    fired.push('buttons_trimmed');
    buttons = buttons.slice(0, 3).map((b) => b.slice(0, 20));
  }

  return { regenerate, fired, reply, buttons, money, missing };
}
