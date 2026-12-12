/**
 * One automatic reply per customer "turn" instead of one per message.
 *
 * The webhook stores each message, returns 200 to Meta at once, and queues a turn job
 * delayed by WHATSAPP_BURST_WAIT_MS (default 10 s). When the job runs it looks at every
 * customer message since our last reply. If a newer message has arrived, it does nothing:
 * that message's own job answers the whole burst. So "salam" + "job chahiye" + "electrician"
 * in quick succession get one answer, and a burst of files gets one acknowledgement.
 *
 * Rollback: WHATSAPP_BURST_WAIT_MS=0 (or WHATSAPP_TURN_QUEUE=off) answers each message straight
 * away in the API process, like before, but still with the new wording and logging.
 */
import { Queue, Worker, type Job } from 'bullmq';
import { redis } from '../../config/redis';
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';
import { sendMessage } from '../whatsappService';
import { recordOutboundMessage } from '../whatsappInboxService';
import { getBotState } from '../whatsappBotStateService';
import { generateWhatsAppReplyDetailed, resolvePersonContext, type PersonContext } from '../whatsappAIService';
import { notifyStaffAlert } from '../staffPushService';
import { pickReplyLanguage, type ReplyLanguage } from './language';
import { fileAckText, fileKindOf, mainFileKind, type FileKind } from './messages';
import { logAiDecision, estimateCostUsd } from './decisionLog';
import { contactTypeForPartnerType, contactTypeSignal, setConversationContactType } from './contactType';
import { assistantMode, runAssistantLiveTurn, runAssistantShadowTurn } from './assistantTurn';

const logger = createLogger('WaTurn');

const QUEUE_NAME = 'whatsapp-turns';
const FILE_ACK_REPEAT_MS = 10 * 60_000;
const HISTORY_LIMIT = 8;

function burstWaitMs(): number {
  const raw = Number(process.env.WHATSAPP_BURST_WAIT_MS ?? 10_000);
  return Number.isFinite(raw) ? Math.max(0, Math.min(raw, 60_000)) : 10_000;
}

function queueEnabled(): boolean {
  // Queued turns are only picked up by the worker this API process starts.
  return (
    burstWaitMs() > 0 &&
    String(process.env.WHATSAPP_TURN_QUEUE || '').toLowerCase() !== 'off' &&
    String(process.env.WHATSAPP_TURN_WORKER || '').toLowerCase() !== 'off'
  );
}

export interface TurnJobData {
  conversationId: string;
  /** The inbound message (whatsapp_messages.id) that started this job. */
  anchorMessageId: string | null;
  phoneNumberId: string;
}

let queue: Queue<TurnJobData> | null = null;
function turnQueue(): Queue<TurnJobData> {
  if (!queue) queue = new Queue<TurnJobData>(QUEUE_NAME, { connection: redis });
  return queue;
}

/** Called by the webhook for each customer message the button bot did not handle. */
export async function scheduleWhatsAppTurn(data: TurnJobData): Promise<'queued' | 'inline'> {
  if (queueEnabled()) {
    try {
      await turnQueue().add('turn', data, {
        delay: burstWaitMs(),
        jobId: `turn-${data.conversationId}-${data.anchorMessageId ?? Date.now()}`,
        attempts: 1,
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      return 'queued';
    } catch (err) {
      logger.warn('Could not queue WhatsApp turn; answering straight away', { err: err instanceof Error ? err.message : String(err) });
    }
  }
  void processWhatsAppTurn(data).catch((err) => logger.error('WhatsApp turn failed', err));
  return 'inline';
}

let worker: Worker<TurnJobData> | null = null;

/** Runs in the API process (started from server.ts). */
export function startWhatsAppTurnWorker(): boolean {
  if (worker || String(process.env.WHATSAPP_TURN_WORKER || '').toLowerCase() === 'off') return false;
  worker = new Worker<TurnJobData>(QUEUE_NAME, (job: Job<TurnJobData>) => processWhatsAppTurn(job.data), {
    connection: redis,
    concurrency: 4,
    stalledInterval: 60_000,
    lockDuration: 60_000,
  });
  worker.on('failed', (job, err) => logger.error('WhatsApp turn job failed', err, { jobId: job?.id }));
  logger.info('WhatsApp turn worker started', { burstWaitMs: burstWaitMs() });
  return true;
}

// ── Turn processing ─────────────────────────────────────────────────────────

interface MessageRow {
  id: string;
  direction: 'inbound' | 'outbound' | 'ai';
  message_type: string | null;
  body: string | null;
  created_at: string;
  mime_type: string | null;
  file_name: string | null;
  kind: string | null;
  file_kind: string | null;
}

const NON_CONVERSATION_PREFIXES = ['[buttons]', '[list]', '[template:', '[Template:', '[FALISHA_BRIDGE]'];

function isCustomerText(m: MessageRow): boolean {
  if (m.direction !== 'inbound' || (m.message_type ?? 'text') !== 'text') return false;
  const body = String(m.body || '').trim();
  return Boolean(body) && !NON_CONVERSATION_PREFIXES.some((p) => body.startsWith(p));
}

function isHistoryText(m: MessageRow): boolean {
  if ((m.message_type ?? 'text') !== 'text') return false;
  const body = String(m.body || '').trim();
  return Boolean(body) && !NON_CONVERSATION_PREFIXES.some((p) => body.startsWith(p));
}

/** What we know about the sender from records, as a conversation type. */
function recordContactType(person: PersonContext): 'candidate' | 'employer' | 'agency' | 'partner' | null {
  if (person.role === 'candidate') return 'candidate';
  if (person.role === 'employer') return 'employer';
  if (person.role === 'partner') return contactTypeForPartnerType(person.partnerType);
  return null;
}

/** Intents where the file itself is the point of the message ("ye meri cv hai" + a PDF). */
const FILE_FIRST_INTENTS = new Set(['document_help', 'application_links', 'unknown', 'greeting']);

async function sendAndRecord(params: {
  conversationId: string;
  phoneNumberId: string;
  to: string;
  body: string;
  raw: Record<string, unknown>;
  countsAsReply: boolean;
}) {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken) throw new Error('WHATSAPP_ACCESS_TOKEN is not configured');
  const sendRes = await sendMessage(params.phoneNumberId, accessToken, params.to, params.body);
  await recordOutboundMessage({
    conversationId: params.conversationId,
    direction: 'ai',
    fromNumberId: params.phoneNumberId,
    toPhoneNumber: params.to,
    body: params.body,
    metaMessageId: sendRes?.messages?.[0]?.id ?? undefined,
    status: 'sent',
    raw: { ...params.raw, response: sendRes },
    countsAsReply: params.countsAsReply,
  }).catch((err) => logger.error('Failed to store automatic reply (fail-open)', err));
}

export async function processWhatsAppTurn(data: TurnJobData): Promise<{ status: string }> {
  const db = supabaseAdminClient();
  const { data: conv } = await db
    .from('whatsapp_conversations')
    .select('id,phone_number,display_name,reply_mode')
    .eq('id', data.conversationId)
    .maybeSingle();
  if (!conv) return { status: 'no_conversation' };
  if ((conv as any).reply_mode !== 'ai') return { status: 'not_ai_mode' };
  const phone = String((conv as any).phone_number);

  const { data: rowsDesc, error } = await db
    .from('whatsapp_messages')
    .select('id,direction,message_type,body,created_at,mime_type,file_name,kind:raw->>kind,file_kind:raw->>file_kind')
    .eq('conversation_id', data.conversationId)
    .order('created_at', { ascending: false })
    .limit(40);
  if (error) throw error;
  const messages = ((rowsDesc as unknown as MessageRow[]) || []).slice().reverse();

  // Everything the customer sent since our (or staff's, or the bot's) last message.
  let lastReplyIndex = -1;
  messages.forEach((m, i) => {
    if (m.direction !== 'inbound') lastReplyIndex = i;
  });
  const burst = messages.slice(lastReplyIndex + 1).filter((m) => m.direction === 'inbound');
  if (!burst.length) return { status: 'already_answered' };
  const newest = burst[burst.length - 1];
  if (data.anchorMessageId && newest.id !== data.anchorMessageId) {
    // A newer message arrived (its own job answers the whole burst), or the anchor was already answered.
    return { status: burst.some((m) => m.id === data.anchorMessageId) ? 'newer_message' : 'already_answered' };
  }

  const texts = burst.filter(isCustomerText).map((m) => String(m.body).trim());
  const fileKinds = burst.map((m) => fileKindOf(m)).filter((k): k is FileKind => Boolean(k));
  const language: ReplyLanguage = pickReplyLanguage(messages.filter(isCustomerText).map((m) => String(m.body)), phone);
  const inboundIds = burst.map((m) => m.id);
  const who = (conv as any).display_name || `+${phone}`;

  const mode = assistantMode();
  // Shadow: the new assistant drafts its own answer beside today's reply (sends nothing).
  if (mode === 'shadow') {
    void runAssistantShadowTurn({ conversationId: data.conversationId, phone, who, burstMessageIds: inboundIds }).catch((err) =>
      logger.warn('Assistant shadow turn failed (non-fatal)', { err: err instanceof Error ? err.message : String(err) }),
    );
  }

  // A cheap first guess for the Employers / Agencies filters (tentative until confirmed).
  const signal = texts.length ? contactTypeSignal(texts.join('\n')) : null;
  if (signal) {
    void setConversationContactType({
      conversationId: data.conversationId,
      type: signal.type,
      source: 'rule',
      confidence: signal.confidence,
      needsCheck: true,
    }).then((changed) => {
      if (changed) {
        void notifyStaffAlert({
          kind: signal.type === 'employer' ? 'new_employer' : 'new_agency',
          conversationId: data.conversationId,
          who,
          body: texts.join(' ').slice(0, 160),
        });
      }
    });
  }

  // Live: the new assistant answers instead of today's reply. If it cannot answer, today's reply runs below.
  if (mode === 'live') {
    const live = await runAssistantLiveTurn({
      conversationId: data.conversationId,
      phone,
      who,
      burstMessageIds: inboundIds,
      send: (body, raw, countsAsReply) =>
        sendAndRecord({ conversationId: data.conversationId, phoneNumberId: data.phoneNumberId, to: phone, body, raw, countsAsReply }),
    });
    if (live.status !== 'fallback') return { status: `assistant_${live.status}` };
    logger.warn('Assistant could not answer; sending the old reply instead', { conversationId: data.conversationId });
  }

  const sendFileAck = async (kind: FileKind, reason: string) => {
    const recentAck = messages.some(
      (m) => m.direction !== 'inbound' && m.kind === 'file_ack' && m.file_kind === kind && Date.now() - Date.parse(m.created_at) < FILE_ACK_REPEAT_MS,
    );
    if (recentAck) return { status: 'file_ack_recently_sent' };
    const body = fileAckText(kind, language);
    let sendError: string | null = null;
    try {
      await sendAndRecord({
        conversationId: data.conversationId,
        phoneNumberId: data.phoneNumberId,
        to: phone,
        body,
        raw: { kind: 'file_ack', file_kind: kind },
        // A PDF goes to the CV pipeline; photos, voice notes and other files stay unread for staff.
        // So does a Word file here: who is writing is not known yet, and only CVs are read.
        countsAsReply: kind === 'pdf',
      });
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
    await logAiDecision({
      conversation_id: data.conversationId,
      inbound_message_ids: inboundIds,
      engine: 'file_ack',
      action: 'file_ack',
      reply_language: language,
      output: { file_kinds: fileKinds, reason },
      reply_text: body,
      sent: !sendError,
      error: sendError,
    });
    return { status: sendError ? 'send_failed' : 'file_ack' };
  };

  // Files only: acknowledge them.
  if (!texts.length) {
    const kind = mainFileKind(fileKinds);
    return kind ? sendFileAck(kind, 'files_only') : { status: 'nothing_to_answer' };
  }

  const combined = texts.join('\n');
  // "ok" / "k" need no answer, but a first "hi" does.
  const shortGreeting = /^(hi|hy|sl)[.!]*$/i.test(combined.trim());
  if (combined.replace(/\s+/g, '').length < 3 && !fileKinds.length && !shortGreeting) return { status: 'too_short' };

  // Who is writing, from records.
  const [personCtx, botState] = await Promise.all([
    resolvePersonContext(phone).catch(() => ({ role: null, name: null } as PersonContext)),
    getBotState(phone).catch(() => null),
  ]);
  if (botState?.data?.name && !personCtx.name) personCtx.name = String(botState.data.name);
  const recordType = recordContactType(personCtx);
  if (recordType) void setConversationContactType({ conversationId: data.conversationId, type: recordType, source: 'record', confidence: 1 });

  const burstStart = messages.indexOf(burst[0]);
  const messageHistory = messages
    .slice(0, burstStart)
    .filter(isHistoryText)
    .slice(-HISTORY_LIMIT)
    .map((m) => ({ role: m.direction === 'inbound' ? ('user' as const) : ('assistant' as const), content: String(m.body).trim() }));

  const result = await generateWhatsAppReplyDetailed({
    from: phone,
    text: combined,
    personCtx,
    botFlow: botState?.flow ?? null,
    messageHistory,
    conversationId: data.conversationId,
    replyLanguage: language,
  });
  const decision = result.decision;

  // The file was the point of the message: acknowledge it rather than asking for documents again.
  const mainKind = mainFileKind(fileKinds);
  if (mainKind && FILE_FIRST_INTENTS.has(decision.intentId) && !decision.shouldSwitchToHuman) {
    return sendFileAck(mainKind, `files_with_text:${decision.intentId}`);
  }

  // Staff may have taken over, or the customer written again, while we were thinking.
  const [{ data: fresh }, { data: newer }] = await Promise.all([
    db.from('whatsapp_conversations').select('reply_mode').eq('id', data.conversationId).maybeSingle(),
    db
      .from('whatsapp_messages')
      .select('id')
      .eq('conversation_id', data.conversationId)
      .gt('created_at', newest.created_at)
      .limit(1),
  ]);
  const superseded = (fresh as any)?.reply_mode !== 'ai' ? 'taken_over' : (newer as any[])?.length ? 'newer_message' : null;

  let sendError: string | null = null;
  if (!superseded && result.reply) {
    try {
      await sendAndRecord({
        conversationId: data.conversationId,
        phoneNumberId: data.phoneNumberId,
        to: phone,
        body: result.reply,
        raw: { kind: result.ok ? 'ai_reply' : 'ai_failed_notice', intent: decision.intentId },
        // A hand-off or failed answer leaves the chat unread so staff see it.
        countsAsReply: result.ok && !decision.shouldSwitchToHuman,
      });
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
      logger.error('Failed to send automatic WhatsApp reply', err, { conversationId: data.conversationId });
    }
  }

  if (!superseded && decision.shouldSwitchToHuman) {
    // Live mode never silences a chat (owner decision, 6 Dec 2026): staff get the alert, the bot keeps answering.
    if (mode !== 'live') {
      const { error: modeError } = await db
        .from('whatsapp_conversations')
        .update({ reply_mode: 'human', taken_over_by: null, taken_over_at: new Date().toISOString() })
        .eq('id', data.conversationId);
      if (modeError) logger.warn('Failed to switch conversation to staff (non-fatal)', { err: modeError.message });
    }
    void notifyStaffAlert({
      kind: 'handoff',
      conversationId: data.conversationId,
      who,
      body: `${decision.handoffReason === 'fees' || decision.handoffReason === 'employer_commercial' ? 'Fees / charges question' : 'Asked for a person'}: "${combined.slice(0, 120)}"`,
    });
  } else if (!superseded && !result.ok) {
    void notifyStaffAlert({ kind: 'ai_failed', conversationId: data.conversationId, who, body: `"${combined.slice(0, 140)}"` });
  }

  await logAiDecision({
    conversation_id: data.conversationId,
    inbound_message_ids: inboundIds,
    engine: 'legacy',
    action: result.ok ? decision.action : 'failed',
    intent: decision.intentId,
    contact_type: recordType,
    reply_language: result.replyLanguage,
    model: result.model,
    input_tokens: result.usage?.input ?? null,
    cached_tokens: result.usage?.cached ?? null,
    output_tokens: result.usage?.output ?? null,
    cost_usd: result.usage ? estimateCostUsd(result.model, result.usage.input, result.usage.cached, result.usage.output) : null,
    latency_ms: result.latencyMs,
    output: { handoff: decision.shouldSwitchToHuman ? decision.handoffReason ?? true : false, fallback_used: result.fallbackUsed, superseded, file_kinds: fileKinds },
    actions: decision.shouldSwitchToHuman && !superseded ? ['handoff'] : [],
    reply_text: result.reply,
    sent: !superseded && !sendError && Boolean(result.reply),
    error: sendError || result.error,
  });

  return { status: superseded ? `superseded:${superseded}` : sendError ? 'send_failed' : decision.shouldSwitchToHuman ? 'handoff' : result.ok ? 'replied' : 'ai_failed_notice' };
}
