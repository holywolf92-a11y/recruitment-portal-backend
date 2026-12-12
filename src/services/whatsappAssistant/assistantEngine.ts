/**
 * The new WhatsApp assistant: one model call per customer turn, strict JSON out, code checks.
 *
 *   router (code)  -> picks ONE prompt module from the contact type
 *   context (code) -> language, contact card, summary, facts, jobs, office now, links already sent
 *   model          -> gpt-6-luna (reasoning effort "none"), gpt-4o-mini fallback, strict schema
 *   checks (code)  -> money, links/numbers, internal words, length, language, empty reply, actions
 *
 * No database access here: the turn runner loads the data, the test suite passes its own.
 */
import { CORE_PROMPT, MODULES, PROMPT_VERSION, type ModuleId } from './assistantPrompts';
import { REPLY_SCHEMA, type AssistantContactType, type AssistantOutput, type HandoffReasonValue } from './replySchema';
import { checkActions, checkDraft, impliedActions, isClosingMessage, phonesIn, urlsIn, workerInTrouble, type ActionResult } from './assistantChecks';
import { factsText, type Fact } from './knowledge';
import { fileKindOf, handoffNoticeText, officeOpensNote, type HandoffReason } from './messages';
import type { OfficeStatus, ReplyLanguage } from './language';
import { estimateCostUsd } from './decisionLog';
import { toldInChat, toldInChatLine } from './toldInChat';
import { ageAdviceForTurn, ageAdviceLine, ageLimitText } from './ageRules';
import { asksForCvFile, completeFileAnswer, gateText, mentionsCvFile, oneFileRuleApplies, withIntro, type GateResult } from './fileGate';
import { ASKS_FEES_RE, channelLinkDue, routeAnswer, VACANCY_CHANNEL_URL, type ChannelLinkDue } from './contactRouting';

export const DEFAULT_ASSISTANT_MODEL = 'gpt-6-luna';
export const DEFAULT_ASSISTANT_FALLBACK_MODEL = 'gpt-4o-mini';
const ATTEMPT_TIMEOUT_MS = 20_000;
const HISTORY_TURNS = 14;
/** A reply that already says when the team will answer (opening day or time). */
const OPENING_MENTIONED = /\b(monday|tomorrow|kal|subah|9\s*(am|baje))\b|پیر|کل|صبح|الاثنين|غدا/i;

export type TypeSource = 'none' | 'rule' | 'ai' | 'record' | 'staff';

export interface ContactCard {
  type: AssistantContactType | null;
  typeSource: TypeSource;
  typeConfidence: number | null;
  /** Shown to the model in this order; empty values are left out. */
  fields: Record<string, string | number | boolean | string[] | null | undefined>;
  hasEmployerRecord?: boolean;
  hasPartnerRecord?: boolean;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

// ── Router ───────────────────────────────────────────────────────────────────

const TYPE_MODULES: Partial<Record<AssistantContactType, ModuleId>> = {
  job_seeker: 'job_seeker',
  candidate: 'candidate',
  employer: 'employer',
  agency: 'agency',
  partner: 'partner',
  other: 'other',
};

/** One module per reply (section 14). 'skip' = never answer (staff numbers). */
export function routeModule(card: ContactCard, staffSpokeLast: boolean): ModuleId | 'skip' {
  if (card.type === 'staff') return 'skip';
  if (staffSpokeLast) return 'after_human';
  const trusted =
    card.typeSource === 'record' ||
    card.typeSource === 'staff' ||
    card.typeSource === 'ai' ||
    (card.typeSource === 'rule' && (card.typeConfidence ?? 0) >= 0.7);
  if (card.type && trusted && TYPE_MODULES[card.type]) return TYPE_MODULES[card.type]!;
  return 'first_contact';
}

// ── Conversation from stored messages ────────────────────────────────────────

export interface StoredMessage {
  id?: string;
  direction: 'inbound' | 'outbound' | 'ai' | string;
  message_type?: string | null;
  body?: string | null;
  mime_type?: string | null;
  file_name?: string | null;
  media_id?: string | null;
  sent_by_user_id?: string | null;
  kind?: string | null;
  is_template?: boolean | null;
  template_name?: string | null;
  /** Meta webhook objects for button taps (stored body is just "[interactive]" / "[button]"). */
  tap?: { button_reply?: { title?: string }; list_reply?: { title?: string } } | null;
  btn?: { text?: string } | null;
}

/** Columns to select from whatsapp_messages for messageForModel. */
export const STORED_MESSAGE_COLUMNS =
  'id,direction,message_type,body,mime_type,file_name,media_id,sent_by_user_id,is_template,template_name,created_at,kind:raw->>kind,' +
  'tap:raw->entry->0->changes->0->value->messages->0->interactive,btn:raw->entry->0->changes->0->value->messages->0->button';

function captionOf(body: string | null | undefined): string {
  const t = String(body || '').trim();
  return t && !t.startsWith('[') ? t : '';
}

/** Other WhatsApp message types, stored as "[type]" (null = leave out). */
const OTHER_EVENTS: Record<string, string | null> = {
  unsupported: '[customer sent something WhatsApp cannot show here, such as a view-once photo, a poll or a new message type]',
  sticker: '[customer sent a sticker]',
  location: '[customer shared a location]',
  contacts: '[customer shared a contact card]',
  order: '[customer sent an order message]',
  reaction: null,
  system: null,
};

/** What one stored message looks like to the model (events in square brackets). */
export function messageForModel(m: StoredMessage): ChatTurn | null {
  const body = String(m.body || '').trim();
  if (m.direction === 'inbound') {
    const kind = fileKindOf(m);
    if (kind) {
      const name = m.file_name ? ` "${m.file_name}"` : '';
      const event =
        kind === 'pdf' ? `[customer sent a PDF file${name}; the team's system reads CVs automatically]`
        : kind === 'word' ? `[customer sent a Word file${name}; the team's system reads CVs automatically]`
        : kind === 'image' ? '[customer sent a photo; it has not been read yet; it may be a document such as a CV, passport or CNIC, and the team will check it]'
        : kind === 'audio' ? '[customer sent a voice note; it could not be listened to and has no transcript]'
        : kind === 'video' ? '[customer sent a video]'
        : `[customer sent a file${name}]`;
      const caption = captionOf(body);
      return { role: 'user', content: caption ? `${event}\n${caption}` : event };
    }
    if (!body || body.startsWith('[FALISHA_BRIDGE]')) return null;
    const bare = body.match(/^\[(\w+)\]$/)?.[1]?.toLowerCase();
    if (bare && OTHER_EVENTS[bare] !== undefined) return OTHER_EVENTS[bare] ? { role: 'user', content: OTHER_EVENTS[bare]! } : null;
    if (/^\[(interactive|button)\]/i.test(body)) {
      const title = String(m.tap?.button_reply?.title || m.tap?.list_reply?.title || m.btn?.text || body.replace(/^\[(interactive|button)\]\s*/i, '')).trim();
      return { role: 'user', content: title ? `[customer tapped the button "${title.slice(0, 60)}"]` : '[customer tapped a menu button]' };
    }
    return { role: 'user', content: body };
  }
  if (!body) return null;
  if (m.is_template || /^\[template:/i.test(body)) {
    return { role: 'assistant', content: `[template message sent: ${m.template_name || body.replace(/^\[template:\s*/i, '').replace(/\].*$/, '')}]` };
  }
  const text = body.replace(/^\[(buttons|list)\]\s*/i, '').slice(0, 600);
  if (m.sent_by_user_id) return { role: 'assistant', content: `${STAFF_PREFIX}${text}` };
  return { role: 'assistant', content: text };
}

const STAFF_PREFIX = '[staff message] ';

/** What staff wrote in this chat (the last five), so it is not lost once the assistant has replied again. */
export function staffToldIn(history: ChatTurn[]): string[] {
  return history
    .filter((t) => t.role === 'assistant' && t.content.startsWith(STAFF_PREFIX))
    .slice(-5)
    .map((t) => t.content.slice(STAFF_PREFIX.length).replace(/\s+/g, ' ').trim().slice(0, 300));
}

/** Merges consecutive messages from the same side, as WhatsApp users send bursts. */
export function mergeTurns(turns: ChatTurn[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const t of turns) {
    const last = out[out.length - 1];
    if (last && last.role === t.role) last.content = `${last.content}\n${t.content}`;
    else out.push({ ...t });
  }
  return out;
}

/** Links and phone numbers we already sent in this chat (so the model does not repeat them). */
export function alreadySentIn(messages: StoredMessage[]): string[] {
  const set = new Set<string>();
  for (const m of messages) {
    if (m.direction === 'inbound') continue;
    for (const u of urlsIn(String(m.body || ''))) set.add(u);
    for (const p of phonesIn(String(m.body || ''))) set.add(p);
  }
  return [...set];
}

// ── Context block ────────────────────────────────────────────────────────────

function officeNowLine(office: OfficeStatus): string {
  if (office.open) return 'open now (closes at 6pm Pakistan time)';
  const when = office.next === 'today' ? 'today at 9am' : office.next === 'tomorrow' ? 'tomorrow at 9am' : 'on Monday at 9am';
  return `closed now; it opens ${when} (Pakistan time)`;
}

function cardText(card: ContactCard): string {
  const lines = [
    `type: ${card.type ?? 'unknown'} (source ${card.typeSource}${card.typeConfidence != null ? `, ${card.typeConfidence}` : ''})`,
  ];
  for (const [key, value] of Object.entries(card.fields)) {
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) continue;
    lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
  }
  return lines.join('\n');
}

export interface ContextInput {
  language: ReplyLanguage;
  alreadySent: string[];
  moduleId: ModuleId;
  card: ContactCard;
  summary: string | null;
  facts: Fact[];
  jobs: string[];
  office: OfficeStatus;
}

/** An assistant message that already introduced itself (as Ayesha, or the old "AI assistant" line). */
export const INTRO_RE = /\bAyesha\b|\bAisha\b|عائشہ|عائشة|\bAI\b[^.\n]{0,25}(assistant|assistent)|AI اسسٹنٹ|اے آئی|مساعدة? (افتراضي|افتراضية|ذكي|ذكية)/i;

export function buildContextBlock(input: ContextInput & { introduced?: boolean; toldLine?: string | null; ageLine?: string | null; channelLink?: ChannelLinkDue | null; fileAnswer?: string | null; fileAsked?: boolean; staffTold?: string[] }): string {
  return [
    `# REPLY LANGUAGE: ${input.language} (detected from the customer's latest message; use it)`,
    `# INTRODUCED: ${input.introduced ? 'yes, you already introduced yourself in this chat; do not do it again' : 'not yet in this chat'}`,
    ...(input.toldLine ? [`# THE CUSTOMER ALREADY TOLD YOU: ${input.toldLine}`] : []),
    ...(input.staffTold?.length ? [`# STAFF ALREADY TOLD THIS CUSTOMER (true, oldest first): ${input.staffTold.map((t) => `"${t}"`).join(' | ')} If the very thing they ask now (the date, the time, the place, a document) is in here, give it from here and never say you do not have it. If they ask about something else that is not in here, do not answer with these details instead: say you do not have it and hand over.`] : []),
    ...(input.ageLine ? [`# THE CUSTOMER'S AGE: ${input.ageLine}`] : []),
    ...(input.channelLink === 'asked' ? [`# CHANNEL LINK: they are asking for a job. If this is a job seeker, include the VACANCIES channel link in this reply (again, if it was sent earlier), as its own sentence, like: "${routeAnswer('vacancies', input.language)}"`] : []),
    ...(input.channelLink === 'first' ? [`# CHANNEL LINK: not sent in this chat yet. If this person is looking for a job (they give a trade or a country, want to apply or register, or talk about a job), include it in this reply as its own sentence, like: "${routeAnswer('vacancies', input.language)}" Leave it out when they only ask for a number, an address, fees, a visa or news about their own case, or report a problem.`] : []),
    ...(input.fileAnswer ? [`# FILE JUST SENT: code has checked it. Put this in your reply, nearly word for word: "${input.fileAnswer}" Also answer the rest of their message. Say nothing else about files or documents.`] : []),
    ...(input.fileAsked ? ['# FILE ALREADY ASKED FOR: you have asked for the CV and passport file in this chat. Do not ask for it again, unless they now ask about the CV, the passport, a photo or the file.'] : []),
    `# ALREADY SENT IN THIS CHAT: ${input.alreadySent.length ? input.alreadySent.join(' ') : 'nothing yet'} (do not send these again unless asked)`,
    `# OFFICE NOW: ${officeNowLine(input.office)}`,
    '',
    `# MODULE: ${input.moduleId}`,
    MODULES[input.moduleId],
    '',
    '# CONTACT CARD',
    cardText(input.card),
    '',
    '# SUMMARY',
    input.summary?.trim() || '(none yet)',
    '',
    '# FACTS',
    factsText(input.facts),
    '',
    '# JOBS (open listings)',
    input.jobs.length
      ? input.jobs.join('\n')
      : '(no matching listings here. Never tell the customer there is no job: say their details are noted and we will update them when a suitable job comes up; if they asked for vacancies, send the VACANCIES channel link)',
  ].join('\n');
}

// ── Model call ───────────────────────────────────────────────────────────────

interface ModelResult {
  output: AssistantOutput | null;
  usage: { input: number; cached: number; output: number };
  error: string | null;
  ms: number;
}

const isReasoningModel = (model: string) => /^(gpt-5|gpt-6|o\d)/i.test(model);

async function callModel(apiKey: string, model: string, messages: Array<{ role: string; content: string }>): Promise<ModelResult> {
  const started = Date.now();
  const base: Record<string, unknown> = { model, messages, response_format: { type: 'json_schema', json_schema: REPLY_SCHEMA } };
  const variants: Array<Record<string, unknown>> = isReasoningModel(model)
    ? [{ ...base, reasoning_effort: 'none', max_completion_tokens: 1200 }, { ...base, max_completion_tokens: 2500 }]
    : [{ ...base, temperature: 0.3, max_tokens: 900 }];
  let lastError = 'no attempt';
  for (const body of variants) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        lastError = `HTTP ${res.status}: ${String(data?.error?.message || '').slice(0, 200)}`;
        // Only a rejected parameter is worth the next variant.
        if (res.status === 400 && /reasoning|unsupported|not supported|unrecognized/i.test(lastError)) continue;
        break;
      }
      const u = data?.usage || {};
      const usage = { input: Number(u.prompt_tokens) || 0, cached: Number(u.prompt_tokens_details?.cached_tokens) || 0, output: Number(u.completion_tokens) || 0 };
      const content = data?.choices?.[0]?.message?.content;
      if (!content) return { output: null, usage, error: data?.choices?.[0]?.message?.refusal ? 'model refused' : 'empty response', ms: Date.now() - started };
      return { output: JSON.parse(content) as AssistantOutput, usage, error: null, ms: Date.now() - started };
    } catch (err) {
      lastError = err instanceof Error && err.name === 'AbortError' ? `timeout after ${ATTEMPT_TIMEOUT_MS} ms` : err instanceof Error ? err.message : String(err);
      break;
    } finally {
      clearTimeout(timer);
    }
  }
  return { output: null, usage: { input: 0, cached: 0, output: 0 }, error: lastError, ms: Date.now() - started };
}

// ── One assistant reply ──────────────────────────────────────────────────────

export interface DraftInput {
  apiKey: string;
  history: ChatTurn[];
  /** Customer messages and events of this turn, oldest first. */
  burst: string[];
  card: ContactCard;
  summary: string | null;
  moduleId: ModuleId;
  language: ReplyLanguage;
  alreadySent: string[];
  facts: Fact[];
  jobs: string[];
  office: OfficeStatus;
  /** The file gate's answer when the customer sent words together with a file. */
  fileAnswer?: string | null;
  model?: string;
  fallbackModel?: string;
}

export interface DraftResult {
  ok: boolean;
  output: AssistantOutput | null;
  reply: string;
  buttons: string[];
  handoff: { needed: boolean; reason: HandoffReasonValue | null; urgency: 'normal' | 'high' | 'urgent'; note: string | null };
  contactType: { proposed: AssistantContactType | null; confidence: number | null; accepted: boolean; why: string };
  actions: ActionResult[];
  checks: string[];
  attempts: number;
  model: string | null;
  fallbackUsed: boolean;
  usage: { input: number; cached: number; output: number };
  costUsd: number | null;
  latencyMs: number;
  error: string | null;
  promptVersion: string;
  moduleId: ModuleId;
  factKeys: string[];
}

/** The file gate answers by itself: the same shape as an AI draft, so logging and sending stay the same. */
export function fileGateDraft(gate: GateResult, moduleId: ModuleId, reply = gate.reply): DraftResult {
  return {
    ok: true,
    output: null,
    reply,
    buttons: [],
    handoff: { needed: false, reason: null, urgency: 'normal', note: null },
    contactType: { proposed: null, confidence: null, accepted: false, why: 'file gate' },
    actions: [],
    checks: [`file_gate:${gate.template}`, ...(reply ? [] : ['file_gate_repeat_skipped'])],
    attempts: 0,
    model: null,
    fallbackUsed: false,
    usage: { input: 0, cached: 0, output: 0 },
    costUsd: 0,
    latencyMs: 0,
    error: null,
    promptVersion: PROMPT_VERSION,
    moduleId,
    factKeys: [],
  };
}

function holdingReply(reason: HandoffReason, input: DraftInput): string {
  const forEmployer = reason === 'fees' && input.card.type === 'employer';
  return handoffNoticeText(forEmployer ? 'employer_commercial' : reason, input.language, input.office);
}

export async function draftAssistantReply(input: DraftInput): Promise<DraftResult> {
  const started = Date.now();
  const model = input.model || process.env.WHATSAPP_ASSISTANT_MODEL || DEFAULT_ASSISTANT_MODEL;
  const fallbackModel = input.fallbackModel || process.env.WHATSAPP_ASSISTANT_FALLBACK_MODEL || DEFAULT_ASSISTANT_FALLBACK_MODEL;
  const facts = factsText(input.facts);
  const introduced = input.history.some((t) => t.role === 'assistant' && INTRO_RE.test(t.content));
  const burstText = input.burst.join('\n');
  // The whole chat (the model sees only the last HISTORY_TURNS), plus the card's country.
  const cardCountry = [input.card.fields.preferred_country, input.card.fields.country].filter(Boolean).join(' ');
  const customerSaid = [...input.history.filter((t) => t.role === 'user').map((t) => t.content), burstText, cardCountry].join('\n');
  // Age limits are for people who want to go abroad, not for an employer describing workers.
  const aboutThemselves = !input.card.type || !['employer', 'agency', 'partner', 'staff'].includes(input.card.type);
  const age = aboutThemselves ? ageAdviceForTurn(burstText, customerSaid) : null;
  const due = channelLinkDue(burstText, input.history.filter((t) => t.role === 'assistant').map((t) => t.content));
  const channelLink = !aboutThemselves || age?.kind === 'outside' || input.fileAnswer?.includes(VACANCY_CHANNEL_URL) || (due === 'first' && input.moduleId === 'after_human') ? null : due;
  const oneFileRule = oneFileRuleApplies(input.card.type, input.moduleId === 'after_human');
  const fileAsked = oneFileRule && !input.fileAnswer && !mentionsCvFile(burstText) && input.history.some((t) => t.role === 'assistant' && asksForCvFile(t.content));
  const staffTold = staffToldIn(input.history);
  const context = buildContextBlock({ ...input, staffTold, introduced, toldLine: toldInChatLine(toldInChat(customerSaid)), ageLine: age ? ageAdviceLine(age, input.language) : null, channelLink, fileAsked });
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: CORE_PROMPT },
    { role: 'system', content: context },
    ...mergeTurns(input.history.slice(-HISTORY_TURNS)),
    { role: 'user', content: burstText },
  ];

  const usage = { input: 0, cached: 0, output: 0 };
  let cost = 0;
  let costKnown = true;
  const checks: string[] = [];
  let usedModel: string | null = null;
  let fallbackUsed = false;
  let output: AssistantOutput | null = null;
  let error: string | null = null;
  let attempts = 0;
  let check = null as ReturnType<typeof checkDraft> | null;

  const addUsage = (m: string, u: ModelResult['usage']) => {
    usage.input += u.input;
    usage.cached += u.cached;
    usage.output += u.output;
    const c = estimateCostUsd(m, u.input, u.cached, u.output);
    if (c === null) costKnown = false;
    else cost += c;
  };

  for (let pass = 0; pass < 2; pass++) {
    attempts++;
    let result = await callModel(input.apiKey, model, messages);
    addUsage(model, result.usage);
    usedModel = model;
    if (!result.output && fallbackModel && fallbackModel !== model) {
      checks.push(`model_failed:${model}`);
      result = await callModel(input.apiKey, fallbackModel, messages);
      addUsage(fallbackModel, result.usage);
      usedModel = fallbackModel;
      fallbackUsed = true;
    }
    if (!result.output) {
      error = result.error;
      break;
    }
    output = result.output;
    check = checkDraft({
      output,
      targetLanguage: input.language,
      burstText,
      allowedMoneyText: `${input.history.filter((t) => t.role === 'user').map((t) => t.content).join('\n')}\n${burstText}\n${facts}`,
      factsText: facts,
      factLabels: input.facts.map((f) => f.label),
      alreadySent: input.alreadySent,
      customerSaid,
      cardType: input.card.type,
      cardTypeFinal: input.card.typeSource === 'record' || input.card.typeSource === 'staff',
      age,
      oneFileRule,
      fileAsked,
      channelLink,
      staffTold,
    });
    checks.push(...check.fired.map((c) => (pass ? `retry:${c}` : c)));
    if (!check.regenerate.length || pass === 1) break;
    messages.push({ role: 'assistant', content: output.reply || '(empty reply)' });
    messages.push({ role: 'system', content: `Your reply was rejected by the checks:\n- ${check.regenerate.join('\n- ')}\nReturn the full JSON again with a corrected reply.` });
  }

  let reply = check?.reply ?? '';
  let handoff: DraftResult['handoff'] = output
    ? { needed: output.handoff.needed, reason: output.handoff.reason, urgency: output.handoff.urgency, note: output.handoff.note_for_staff }
    : { needed: true, reason: 'not_resolved', urgency: 'normal', note: 'The assistant could not produce a reply.' };

  // What code does when the model still breaks a rule after one retry.
  if (!output) {
    reply = holdingReply('ai_failed', input);
    checks.push('no_model_output');
  } else if (check && check.money.length) {
    reply = holdingReply('fees', input);
    handoff = { needed: true, reason: 'money', urgency: handoff.urgency, note: handoff.note || 'Asked about fees or money.' };
    checks.push('money_replaced_with_holding_line');
  } else if (check && check.fired.includes('internal_words')) {
    reply = holdingReply('ai_failed', input);
    handoff = { needed: true, reason: 'not_resolved', urgency: handoff.urgency, note: handoff.note };
    checks.push('internal_words_replaced_with_holding_line');
  } else if (!reply && !(isClosingMessage(burstText) && !handoff.needed)) {
    reply = holdingReply(handoff.needed ? 'asked_for_person' : 'ai_failed', input);
    checks.push('empty_replaced_with_holding_line');
  } else if (check?.fired.includes('accepts_without_file')) {
    // Owner's output filter: still takes a photo or typed text after the retry.
    reply = withIntro(gateText('T_ASK_FILE', input.language), input.language, introduced);
    checks.push('replaced_with_ask_file');
  } else if (check?.missing && input.language !== 'arabic') {
    // Owner's routing (12 Dec 2026) still left out after the retry: code adds the line itself.
    const line = check.missing === 'age_limit' ? ageLimitText(age!.limits, input.language) : routeAnswer(check.missing, input.language);
    if (check.fired.includes('landline_to_employer')) reply = line;
    else reply = check.missing === 'age_limit' ? `${line}\n${reply}` : `${reply}\n${line}`;
    checks.push(`added_by_code:${check.missing}`);
  }

  // Type: a record or staff type is final; the AI may only fill in an unknown or weaker one.
  let contactType: DraftResult['contactType'] = { proposed: output?.contact_type ?? null, confidence: output?.contact_type_confidence ?? null, accepted: false, why: 'no output' };
  if (output) {
    const proposed = output.contact_type;
    if (input.card.typeSource === 'record' || input.card.typeSource === 'staff') {
      contactType = { ...contactType, why: 'card type is final' };
      if (proposed !== input.card.type) checks.push('type_ignored');
    } else if (proposed === 'unknown' || proposed === 'staff') {
      contactType = { ...contactType, why: proposed === 'staff' ? 'only staff can mark staff' : 'unknown' };
    } else if (output.contact_type_confidence < 0.8) {
      contactType = { ...contactType, why: 'confidence below 0.8' };
    } else {
      contactType = { ...contactType, accepted: true, why: 'accepted' };
    }
  }

  const cardFacts = {
    name: (input.card.fields.name as string) || null,
    trade: (input.card.fields.trade as string) || null,
    companyName: (input.card.fields.company_name as string) || null,
    hasEmployerRecord: input.card.hasEmployerRecord,
    hasPartnerRecord: input.card.hasPartnerRecord,
    jobsAvailable: input.jobs.length > 0,
  };
  if (output) {
    const typeAfter = contactType.accepted ? contactType.proposed : input.card.type;
    const added = impliedActions(output, typeAfter, cardFacts);
    if (added.length) {
      output.actions = [...output.actions, ...added];
      for (const a of added) checks.push(`action_added:${a}`);
    }
  }
  const actions = output ? checkActions(output, cardFacts) : [];
  for (const a of actions) if (a.status === 'skipped') checks.push(`action_skipped:${a.action}`);

  // Agency rule (section 14): once the agency is saved, the partnerships team takes over.
  if (!handoff.needed && actions.some((a) => a.action === 'save_agency_lead' && a.status === 'ok')) {
    handoff = { needed: true, reason: 'agency_partnership', urgency: 'normal', note: handoff.note || 'Agency details collected; partnerships team to reply.' };
    checks.push('agency_handoff_added');
  }

  // An employer asking about charges is a sales question: staff must know, whatever number was given.
  const typeNow = contactType.accepted ? contactType.proposed : input.card.type;
  if (output && !handoff.needed && typeNow === 'employer' && ASKS_FEES_RE.test(burstText)) {
    handoff = { needed: true, reason: 'employer_commercial', urgency: 'normal', note: handoff.note || 'Employer asked about charges.' };
    checks.push('employer_handoff_added');
  }

  if (output && reply && input.fileAnswer && typeNow !== 'employer' && typeNow !== 'agency' && handoff.urgency !== 'urgent') {
    const complete = completeFileAnswer(reply, input.fileAnswer, input.language);
    if (complete !== reply) checks.push('file_answer_added');
    reply = complete;
  }

  // Unpaid wages or a passport kept by the company: never depends on the AI remembering to alert staff.
  if (output && aboutThemselves && handoff.urgency !== 'urgent' && workerInTrouble(burstText, customerSaid)) {
    handoff = { needed: true, reason: 'worker_abroad_problem', urgency: 'urgent', note: handoff.note || 'Worker reports unpaid salary or a passport kept by the company.' };
    checks.push('urgent_handoff_added');
  }

  // Handed over while the office is closed: tell the customer when it opens.
  const closedNote = handoff.needed ? officeOpensNote(input.language, input.office) : null;
  if (closedNote && reply && !reply.includes(closedNote) && !OPENING_MENTIONED.test(reply)) {
    reply = `${reply}\n\n${closedNote}`;
    checks.push('closed_note_added');
  }

  return {
    ok: Boolean(output),
    output,
    reply,
    buttons: check?.buttons ?? [],
    handoff,
    contactType,
    actions,
    checks,
    attempts,
    model: usedModel,
    fallbackUsed,
    usage,
    costUsd: costKnown ? Number(cost.toFixed(6)) : null,
    latencyMs: Date.now() - started,
    error,
    promptVersion: PROMPT_VERSION,
    moduleId: input.moduleId,
    factKeys: input.facts.map((f) => `${f.key}:${f.status}`),
  };
}
