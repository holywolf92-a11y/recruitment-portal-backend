/**
 * Runs the new assistant for one customer turn (WHATSAPP_ASSISTANT_MODE).
 *
 *  off     nothing runs (default); today's replies as before
 *  shadow  the assistant drafts a reply beside today's reply and logs it (sent = false).
 *          Nothing is sent and no records are created.
 *  live    the assistant answers the customer instead of today's reply. If it cannot
 *          produce an answer, today's reply goes out instead (status 'fallback').
 *          Its actions run (candidate, employer lead, agency application, portal link).
 *          A hand-off never silences the chat: staff get a phone alert and the assistant
 *          keeps answering (owner decision, 6 Dec 2026: the team rarely replies).
 *  pilot   treated as live.
 *
 * Both modes keep two staff-facing things up to date: the contact type (an AI guess shows
 * "?" until confirmed, never over a record or a staff choice) and the chat summary.
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';
import { resolvePersonContext, type PersonContext } from '../whatsappAIService';
import { notifyStaffAlert } from '../staffPushService';
import {
  draftAssistantReply,
  alreadySentIn,
  messageForModel,
  routeModule,
  STORED_MESSAGE_COLUMNS,
  fileGateDraft,
  INTRO_RE,
  type ContactCard,
  type DraftResult,
  type StoredMessage,
  type TypeSource,
} from './assistantEngine';
import { runAssistantActions, type ActionOutcome } from './assistantActions';
import { loadFacts } from './knowledge';
import { officeStatus, pickReplyLanguage, type ReplyLanguage } from './language';
import { cvReaderTakes, fileKindOf } from './messages';
import { looksLikeBusinessFile, runFileGate } from './fileGate';
import { gateFilesOf } from './fileGateMedia';
import { countriesMentioned } from './toldInChat';
import { logAiDecision } from './decisionLog';
import { contactTypeForPartnerType, contactTypeSignal, setConversationContactType } from './contactType';
import type { AssistantContactType } from './replySchema';
import type { ModuleId } from './assistantPrompts';

const logger = createLogger('WaAssistant');

export { assistantMode, type AssistantMode } from './assistantMode';

const SUMMARY_MAX_CHARS = 800;

/** Contact card from our records (candidate, employer lead, partner) and the chat's stored type. */
export function cardFromRecords(
  person: PersonContext,
  conv: { contact_type?: string | null; contact_type_source?: string | null; contact_type_confidence?: number | null },
): ContactCard {
  const fields: ContactCard['fields'] = {};
  let type: AssistantContactType | null = null;
  let typeSource: TypeSource = 'none';
  let typeConfidence: number | null = null;

  if (person.role === 'candidate') {
    type = 'candidate';
    typeSource = 'record';
    typeConfidence = 1;
    const onFile = [person.cvReceived ? 'CV' : null, person.passportReceived ? 'Passport' : null].filter(Boolean) as string[];
    Object.assign(fields, {
      name: person.name,
      candidate_code: person.candidateCode,
      status: person.status,
      trade: person.position,
      experience_years: person.experienceYears,
      preferred_country: person.countryOfInterest,
      documents_on_file: onFile,
      // Owner to confirm which document comes first after the CV (proposal section 19); passport assumed.
      next_document: person.cvReceived && !person.passportReceived ? 'passport (as a PDF or Word file, never a photo)' : null,
    });
  } else if (person.role === 'employer') {
    type = 'employer';
    typeSource = 'record';
    typeConfidence = 1;
    Object.assign(fields, {
      name: person.name,
      company_name: person.companyName,
      roles: person.professions ? `${person.professions}${person.quantity ? ` (${person.quantity})` : ''}` : null,
      country: person.country,
      city: person.city,
      lead_status: person.leadStatus,
    });
  } else if (person.role === 'partner') {
    type = contactTypeForPartnerType(person.partnerType);
    typeSource = 'record';
    typeConfidence = 1;
    Object.assign(fields, {
      name: person.name,
      company_name: person.companyName,
      partner_type: person.partnerType,
      partner_status: person.partnerStatus,
      city_country: person.cityCountry,
    });
  } else if (person.name) {
    fields.name = person.name;
  }

  const stored = (conv.contact_type || null) as AssistantContactType | null;
  const storedSource = (conv.contact_type_source || 'none') as TypeSource;
  // A staff choice beats our records; otherwise records beat any stored guess.
  if (stored && (storedSource === 'staff' || typeSource === 'none')) {
    type = stored;
    typeSource = storedSource;
    typeConfidence = conv.contact_type_confidence ?? null;
  }

  return {
    type,
    typeSource,
    typeConfidence,
    fields,
    hasEmployerRecord: person.role === 'employer',
    hasPartnerRecord: person.role === 'partner',
  };
}

export interface AssistantTurnParams {
  conversationId: string;
  phone: string;
  who: string;
  /** The customer messages of this turn (from the turn queue). Today's reply may already be stored after them. */
  burstMessageIds: string[];
}

const GATE_REPEAT_MS = 10 * 60_000;

interface PreparedTurn {
  conv: { ai_summary?: string | null };
  burstRows: StoredMessage[];
  burst: string[];
  lastBurstAt: string | null;
  card: ContactCard;
  moduleId: ModuleId;
  language: ReplyLanguage;
  chatHasCvFile: boolean;
  burstNeedsStaffEyes: boolean;
  draft: DraftResult;
}

/** Loads the chat, builds the context and drafts the reply. Returns a reason string when there is nothing to do. */
async function prepareAssistantTurn(params: AssistantTurnParams, mode: 'shadow' | 'live'): Promise<PreparedTurn | string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return 'no_openai_key';
  const db = supabaseAdminClient();

  const [{ data: conv, error: convError }, { data: rowsDesc, error: msgError }] = await Promise.all([
    db
      .from('whatsapp_conversations')
      .select('id,reply_mode,contact_type,contact_type_source,contact_type_confidence,ai_summary')
      .eq('id', params.conversationId)
      .maybeSingle(),
    db
      .from('whatsapp_messages')
      .select(STORED_MESSAGE_COLUMNS)
      .eq('conversation_id', params.conversationId)
      .order('created_at', { ascending: false })
      .limit(40),
  ]);
  if (convError || msgError || !conv) {
    logger.warn('Assistant: could not load the chat', { err: (convError || msgError)?.message });
    return 'load_failed';
  }

  const all = ((rowsDesc as unknown as Array<StoredMessage & { created_at?: string }>) || []).slice().reverse();
  const ids = new Set(params.burstMessageIds);
  const firstBurst = all.findIndex((m) => m.id && ids.has(m.id));
  if (firstBurst < 0) return 'burst_not_found';
  // Only what the customer saw before this turn; a reply to it (if already stored) is ignored.
  const lastBurst = all.reduce((last, m, i) => (m.id && ids.has(m.id) ? i : last), firstBurst);
  const messages = all.slice(0, lastBurst + 1);
  const burstRows = messages.filter((m) => m.id && ids.has(m.id));
  const burst = burstRows.map(messageForModel).filter(Boolean).map((t) => t!.content);
  if (!burst.length) return 'nothing_to_answer';

  const before = all.slice(0, firstBurst);
  const lastReplyBefore = [...before].reverse().find((m) => m.direction !== 'inbound');
  const staffSpokeLast = Boolean(lastReplyBefore?.sent_by_user_id);
  const history = before.map(messageForModel).filter((t): t is NonNullable<typeof t> => Boolean(t));

  const person = await resolvePersonContext(params.phone).catch(() => ({ role: null, name: null }) as PersonContext);
  const card = cardFromRecords(person, conv as any);
  // The turn's quick rule check runs at the same time and may not be saved yet: apply it here too.
  if (card.typeSource === 'none') {
    const signal = contactTypeSignal(burstRows.filter((m) => m.direction === 'inbound').map((m) => String(m.body || '')).join('\n'));
    if (signal) Object.assign(card, { type: signal.type, typeSource: 'rule', typeConfidence: signal.confidence });
  }
  const moduleId = routeModule(card, staffSpokeLast);
  if (moduleId === 'skip') return 'staff_number';

  // Typed words only (captions included); events such as "[customer sent a photo]" say nothing about language.
  const customerTexts = messages
    .filter((m) => m.direction === 'inbound')
    .map((m) => String(m.body || '').trim())
    .filter((t) => t && !t.startsWith('['));
  const language = pickReplyLanguage(customerTexts, params.phone);
  const facts = await loadFacts(mode);
  // PDF and Word CVs are read by the CV reader (photos are not), so such a file means "it registers them".
  const chatHasCvFile = all.some((m) => m.direction === 'inbound' && cvReaderTakes(fileKindOf(m), card.type));
  // Every other file (photos, videos, unread voice notes, an employer's Word file) needs a person to look at it: leave the chat unread.
  let burstNeedsStaffEyes = burstRows.some((m) => {
    const kind = m.direction === 'inbound' ? fileKindOf(m) : null;
    return kind !== null && (!cvReaderTakes(kind, card.type) || looksLikeBusinessFile(String(m.file_name || '')));
  });

  // Files are checked by code first (owner's file gate); the AI only answers words.
  const gate = runFileGate({
    files: await gateFilesOf(burstRows),
    fileNames: burstRows.map((m) => String(m.file_name || '')).filter(Boolean),
    customerSaid: customerTexts.join('\n'),
    texts: burstRows.filter((m) => m.direction === 'inbound').map((m) => String(m.body || '').trim()).filter((t) => t && !t.startsWith('[')),
    earlierFile: before.some((m) => m.direction === 'inbound' && ['pdf', 'word'].includes(String(fileKindOf(m)))),
    outbound: before.filter((m) => m.direction !== 'inbound').map((m) => String(m.body || '')),
    documentsOnFile: Array.isArray(card.fields.documents_on_file) ? card.fields.documents_on_file : [],
    contactType: card.type,
    staffSpokeLast,
    language,
    introduced: before.some((m) => m.direction !== 'inbound' && INTRO_RE.test(String(m.body || ''))),
    countryKnown: Boolean(card.fields.preferred_country) || countriesMentioned(customerTexts.join('\n')).length > 0,
  });
  if (gate?.staffShouldLook) burstNeedsStaffEyes = true;
  // Ten photos in a row get one answer, not ten.
  const justSaid =
    gate !== null &&
    before.some((m) => m.direction !== 'inbound' && String(m.body || '').includes(gate.answer) && Date.now() - Date.parse(m.created_at || '') < GATE_REPEAT_MS);

  const draft = gate?.sendAsIs ? fileGateDraft(gate, moduleId, justSaid ? '' : gate.reply) : await draftAssistantReply({
    apiKey,
    fileAnswer: gate && !justSaid ? gate.answer : null,
    history,
    burst,
    card,
    summary: (conv as any).ai_summary ?? null,
    moduleId,
    language,
    alreadySent: alreadySentIn(before),
    facts,
    jobs: [],
    office: officeStatus(),
  });

  return {
    conv: conv as any,
    burstRows,
    burst,
    lastBurstAt: (burstRows[burstRows.length - 1] as any)?.created_at ?? null,
    card,
    moduleId,
    language,
    chatHasCvFile,
    burstNeedsStaffEyes,
    draft,
  };
}

function decisionRow(params: AssistantTurnParams, p: PreparedTurn, extra: { action: string; sent: boolean; mode: string; error?: string | null; actions?: string[]; output?: Record<string, unknown> }) {
  const { draft, card } = p;
  return {
    conversation_id: params.conversationId,
    inbound_message_ids: p.burstRows.map((m) => m.id).filter(Boolean) as string[],
    engine: 'assistant' as const,
    action: extra.action,
    intent: draft.output?.intent ?? null,
    contact_type: draft.contactType.accepted ? draft.contactType.proposed : card.type,
    reply_language: p.language,
    model: draft.model,
    module: draft.moduleId,
    prompt_version: draft.promptVersion,
    input_tokens: draft.usage.input,
    cached_tokens: draft.usage.cached,
    output_tokens: draft.usage.output,
    cost_usd: draft.costUsd,
    latency_ms: draft.latencyMs,
    output: {
      mode: extra.mode,
      ai: draft.output,
      handoff: draft.handoff,
      contact_type: draft.contactType,
      card_type: { type: card.type, source: card.typeSource },
      buttons: draft.buttons,
      attempts: draft.attempts,
      fallback_used: draft.fallbackUsed,
      facts: draft.factKeys,
      office_open: officeStatus().open,
      ...extra.output,
    },
    checks: draft.checks,
    actions: extra.actions ?? draft.actions.map((a) => (a.status === 'ok' ? a.action : `${a.action}:skipped`)),
    reply_text: draft.reply,
    sent: extra.sent,
    error: extra.error ?? draft.error,
  };
}

/** Staff-facing updates after a turn: the contact type (with alert on a new employer/agency) and the summary. */
async function applyStaffSideEffects(params: AssistantTurnParams, p: PreparedTurn): Promise<void> {
  const db = supabaseAdminClient();
  const { draft } = p;
  if (draft.contactType.accepted && draft.contactType.proposed) {
    const proposed = draft.contactType.proposed;
    // Fresh read: the quick rule check at the start of the turn may already have set this type
    // (and alerted staff); do not alert twice.
    const { data: current } = await db.from('whatsapp_conversations').select('contact_type').eq('id', params.conversationId).maybeSingle();
    const typeBefore = ((current as any)?.contact_type ?? null) as string | null;
    const changed = await setConversationContactType({
      conversationId: params.conversationId,
      type: proposed,
      source: 'ai',
      confidence: draft.contactType.confidence,
      needsCheck: true,
    });
    if (changed && proposed !== typeBefore && (proposed === 'employer' || proposed === 'agency')) {
      void notifyStaffAlert({
        kind: proposed === 'employer' ? 'new_employer' : 'new_agency',
        conversationId: params.conversationId,
        who: params.who,
        body: p.burst.join(' ').slice(0, 160),
      });
    }
  } else if (p.card.typeSource === 'record' && p.card.type) {
    void setConversationContactType({ conversationId: params.conversationId, type: p.card.type, source: 'record', confidence: 1 });
  }
  const update = draft.output?.summary_update?.trim();
  if (update) {
    const previous = String(p.conv.ai_summary || '').trim();
    let next = previous ? `${previous}\n${update}` : update;
    if (next.length > SUMMARY_MAX_CHARS) next = next.slice(next.length - SUMMARY_MAX_CHARS).replace(/^[^\n]*\n/, '');
    const { error } = await db.from('whatsapp_conversations').update({ ai_summary: next }).eq('id', params.conversationId);
    if (error) logger.warn('Assistant: could not save the summary (non-fatal)', { err: error.message });
  }
}

// ── Shadow ───────────────────────────────────────────────────────────────────

export async function runAssistantShadowTurn(params: AssistantTurnParams): Promise<void> {
  const p = await prepareAssistantTurn(params, 'shadow');
  if (typeof p === 'string') return;
  const { draft } = p;
  const action = !draft.ok ? 'shadow_failed' : draft.handoff.needed ? 'shadow_handoff' : draft.reply ? 'shadow_reply' : 'shadow_no_reply';
  await logAiDecision(decisionRow(params, p, { action, sent: false, mode: 'shadow' }));
  await applyStaffSideEffects(params, p);
}

// ── Live ─────────────────────────────────────────────────────────────────────

export interface LiveTurnParams extends AssistantTurnParams {
  /** Sends the text to the customer and stores it in the inbox (turnService.sendAndRecord). */
  send: (body: string, raw: Record<string, unknown>, countsAsReply: boolean) => Promise<void>;
}

export type LiveTurnStatus =
  | 'replied'
  | 'handoff'
  | 'no_reply'
  | 'fallback'
  | 'send_failed'
  | `superseded:${string}`
  | `skipped:${string}`;

/** Handed-over chats stay with the assistant; this tells staff what needs a person. */
function alertForHandoff(params: AssistantTurnParams, p: PreparedTurn): void {
  const h = p.draft.handoff;
  const label: Record<string, string> = {
    asked_for_person: 'Asked for a person',
    money: 'Fees / money question',
    complaint: 'Complaint',
    worker_abroad_problem: 'Worker abroad needs help',
    possible_fraud: 'Possible fraud in Falisha\'s name',
    case_details: 'Needs case details',
    employer_commercial: 'Employer: prices / terms',
    agency_partnership: 'Agency partnership',
    not_resolved: 'Could not help',
  };
  const urgent = h.urgency === 'urgent';
  const customer = p.burst.filter((b) => !b.startsWith('[')).join(' ').slice(0, 100);
  void notifyStaffAlert({
    kind: urgent ? 'urgent' : 'handoff',
    conversationId: params.conversationId,
    who: params.who,
    body: `${label[String(h.reason)] || 'Needs a person'}: ${h.note || (customer ? `"${customer}"` : '')}`.slice(0, 180),
  });
}

export async function runAssistantLiveTurn(params: LiveTurnParams): Promise<{ status: LiveTurnStatus }> {
  let p: PreparedTurn | string;
  try {
    p = await prepareAssistantTurn(params, 'live');
  } catch (err) {
    logger.warn('Assistant live turn could not run; using today\'s reply', { err: err instanceof Error ? err.message : String(err) });
    return { status: 'fallback' };
  }
  if (p === 'staff_number' || p === 'nothing_to_answer') return { status: `skipped:${p}` };
  if (typeof p === 'string') return { status: 'fallback' };
  const { draft } = p;

  if (!draft.ok) {
    await logAiDecision(decisionRow(params, p, { action: 'live_failed_fallback', sent: false, mode: 'live' }));
    return { status: 'fallback' };
  }

  // Staff may have taken over, or the customer written again, while the assistant was thinking.
  const db = supabaseAdminClient();
  const [{ data: fresh }, { data: newer }] = await Promise.all([
    db.from('whatsapp_conversations').select('reply_mode').eq('id', params.conversationId).maybeSingle(),
    p.lastBurstAt
      ? db.from('whatsapp_messages').select('id').eq('conversation_id', params.conversationId).eq('direction', 'inbound').gt('created_at', p.lastBurstAt).limit(1)
      : Promise.resolve({ data: [] as any[] }),
  ]);
  const superseded = (fresh as any)?.reply_mode !== 'ai' ? 'taken_over' : (newer as any[])?.length ? 'newer_message' : null;
  if (superseded) {
    await logAiDecision(decisionRow(params, p, { action: `live_superseded_${superseded}`, sent: false, mode: 'live' }));
    return { status: `superseded:${superseded}` };
  }

  let sendError: string | null = null;
  if (draft.reply) {
    try {
      await params.send(
        draft.reply,
        { kind: 'assistant_reply', engine: 'assistant', intent: draft.output?.intent ?? null, handoff: draft.handoff.needed ? draft.handoff.reason : null, prompt_version: draft.promptVersion },
        // A hand-off, or a photo/file a person must look at, leaves the chat unread so it stands out for staff.
        !draft.handoff.needed && !p.burstNeedsStaffEyes,
      );
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
      logger.error('Assistant reply could not be sent', err, { conversationId: params.conversationId });
    }
  }

  // No more button menus in live mode: drop any half-finished menu form, so the old bot's
  // button reminders never fire for this chat.
  if (!sendError) {
    const { error: flowError } = await db
      .from('whatsapp_conversations')
      .update({ bot_flow: null, bot_step: null, bot_data: {} })
      .eq('id', params.conversationId)
      .not('bot_flow', 'is', null);
    if (flowError) logger.warn('Assistant: could not clear the old menu state (non-fatal)', { err: flowError.message });
  }

  let outcomes: ActionOutcome[] = [];
  if (!sendError && draft.output) {
    outcomes = await runAssistantActions(draft.actions, {
      conversationId: params.conversationId,
      phone: params.phone,
      fields: draft.output.fields_to_save,
      card: p.card,
      chatHasCvFile: p.chatHasCvFile,
      who: params.who,
    });
  }
  if (!sendError && draft.handoff.needed) alertForHandoff(params, p);

  const action = sendError ? 'live_send_failed' : draft.handoff.needed ? 'live_handoff' : draft.reply ? 'live_reply' : 'live_no_reply';
  await logAiDecision(
    decisionRow(params, p, {
      action,
      sent: Boolean(draft.reply) && !sendError,
      mode: 'live',
      error: sendError,
      actions: outcomes.map((o) => `${o.action}:${o.status}${o.detail ? ` (${o.detail})` : ''}`.slice(0, 200)),
      output: { action_outcomes: outcomes },
    }),
  );
  await applyStaffSideEffects(params, p);

  if (sendError) return { status: 'send_failed' };
  return { status: draft.handoff.needed ? 'handoff' : draft.reply ? 'replied' : 'no_reply' };
}
