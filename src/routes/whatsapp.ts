import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler, createLogger } from '../utils/errorHandling';
import { whatsappLimiter } from '../middleware/rateLimit';
import { webhookLoggingMiddleware, webhookErrorMonitor } from '../middleware/webhookLogger';
import { createInboxMessage } from '../services/inboxService';
import { supabaseAdminClient } from '../config/database';
import {
  extractMessageData,
  validateWebhookSignature,
  validateWebhookToken,
  sendMessage
} from '../services/whatsappService';
import { AppError, ErrorType } from '../utils/errorHandling';
import {
  recordInboundMessage,
  recordOutboundMessage,
  updateMessageStatus,
} from '../services/whatsappInboxService';
import { whatsappMediaQueue } from '../config/queue';
import { handleBotMessageFrom, BotIncoming } from '../services/whatsappBotService';
import { notifyStaffOfInboundWhatsApp } from '../services/staffPushService';
import { scheduleWhatsAppTurn } from '../services/whatsappAssistant/turnService';
import { assistantMode } from '../services/whatsappAssistant/assistantMode';

/** Extract interactive button/list selection from the raw webhook payload. */
function extractInteractiveData(body: any): { id: string; title: string } {
  try {
    const msg = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (msg?.type !== 'interactive') return { id: '', title: '' };
    const ia = msg.interactive;
    if (ia?.type === 'button_reply') {
      return { id: ia.button_reply?.id ?? '', title: ia.button_reply?.title ?? '' };
    }
    if (ia?.type === 'list_reply') {
      return { id: ia.list_reply?.id ?? '', title: ia.list_reply?.title ?? '' };
    }
  } catch { /* ignore */ }
  return { id: '', title: '' };
}

// ── Internal company numbers — skip AI/bot, process docs silently ─────────────
// Format: international without leading '+' (WhatsApp sends 92xxxxxxxxxx for PK)
const INTERNAL_NUMBERS = new Set([
  '923005787762',
  '923005547806',
  '923451897011',
  '923465028305',
]);

// ── Developer / tester numbers — always get full bot experience ───────────────
// These numbers are used to test all flows (job seeker, partner, employer).
// The webhook auto-resets them to AI mode on every message so they never get
// stuck in 'human' takeover mode accidentally.
const DEVELOPER_NUMBERS = new Set([
  '46727676973', // Developer test number — tests job seeker / partner / employer flows
  '923303333335', // Owner test number — should always receive AI/bot replies for live testing
]);

const UNSUPPORTED_WHATSAPP_FILE_EXTENSIONS = new Set([
  '.lnk', '.exe', '.dll', '.bat', '.cmd', '.msi', '.scr',
  '.zip', '.rar', '.7z', '.tar', '.gz',
  '.mp4', '.mp3', '.avi', '.mov', '.mkv', '.wav', '.flac',
]);

function isInternalNumber(phone: string): boolean {
  const normalized = phone.replace(/^\+/, '').trim();
  // Also handle if number is stored as 0xxx (convert to 92xxx Pakistan format)
  const withCountry = normalized.startsWith('0') ? '92' + normalized.slice(1) : normalized;
  return INTERNAL_NUMBERS.has(normalized) || INTERNAL_NUMBERS.has(withCountry);
}

function getUnsupportedWhatsAppFileExtension(fileName?: string | null): string | null {
  if (!fileName) return null;
  const dot = fileName.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = fileName.slice(dot).toLowerCase();
  return UNSUPPORTED_WHATSAPP_FILE_EXTENSIONS.has(ext) ? ext : null;
}

function isDeveloperNumber(phone: string): boolean {
  const normalized = phone.replace(/^\+/, '').trim();
  return DEVELOPER_NUMBERS.has(normalized);
}

const router = Router();
const logger = createLogger('WhatsAppRoute');

// Apply logging and error monitoring
router.use(webhookLoggingMiddleware('whatsapp'));
router.use(webhookErrorMonitor('whatsapp'));

function getWamid(body: any): string | undefined {
  try {
    return body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id;
  } catch {
    return undefined;
  }
}

/**
 * The business number the webhook event was sent to. The app still receives for the
 * retired +92 312 5569101 as well as the live number (WHATSAPP_PHONE_NUMBER_ID,
 * +92 330 0491387).
 */
function getReceivingPhoneNumberId(body: any): string | undefined {
  const id = body?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

// ── Retired number: no bot, no AI, only a "we moved" notice ──────────────────
// Messages to any number other than WHATSAPP_PHONE_NUMBER_ID are still stored (and CVs
// still processed), but the only thing ever sent back from that number is this notice,
// at most once per person every 7 days.
const MOVED_NOTICE_MARKER = 'This WhatsApp number is no longer in use.';
const MOVED_NOTICE_TEXT = [
  MOVED_NOTICE_MARKER,
  'Please message Falisha Manpower Enterprises on our new number: *+92 330 0491387*',
  'https://wa.me/923300491387',
  '',
  'یہ واٹس ایپ نمبر اب استعمال میں نہیں ہے۔ براہِ کرم فلیشا مین پاور کے نئے نمبر +92 330 0491387 پر میسج کریں۔',
].join('\n');
const MOVED_NOTICE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
// Claimed before the send so a burst of messages from one person gets a single notice.
const movedNoticeClaims = new Map<string, number>();

async function sendMovedNotice(params: {
  retiredPhoneNumberId: string;
  accessToken: string;
  to: string;
  conversationId: string | null;
}): Promise<'sent' | 'already_sent'> {
  const { retiredPhoneNumberId, accessToken, to, conversationId } = params;
  const now = Date.now();
  const claimedAt = movedNoticeClaims.get(to);
  if (claimedAt && now - claimedAt < MOVED_NOTICE_INTERVAL_MS) return 'already_sent';
  movedNoticeClaims.set(to, now);
  if (movedNoticeClaims.size > 5000) {
    for (const [phone, at] of movedNoticeClaims) {
      if (now - at >= MOVED_NOTICE_INTERVAL_MS) movedNoticeClaims.delete(phone);
    }
  }

  try {
    // Survives restarts: a notice already stored for this chat in the last 7 days counts.
    if (conversationId) {
      const db = supabaseAdminClient();
      const { data, error } = await db
        .from('whatsapp_messages')
        .select('id')
        .eq('conversation_id', conversationId)
        .neq('direction', 'inbound')
        .eq('from_number', retiredPhoneNumberId)
        .like('body', `${MOVED_NOTICE_MARKER}%`)
        .gte('created_at', new Date(now - MOVED_NOTICE_INTERVAL_MS).toISOString())
        .limit(1);
      if (!error && data && data.length > 0) return 'already_sent';
    }

    const sendRes = await sendMessage(retiredPhoneNumberId, accessToken, to, MOVED_NOTICE_TEXT);
    if (conversationId) {
      try {
        await recordOutboundMessage({
          conversationId,
          direction: 'outbound',
          fromNumberId: retiredPhoneNumberId,
          toPhoneNumber: to,
          body: MOVED_NOTICE_TEXT,
          metaMessageId: sendRes?.messages?.[0]?.id ?? undefined,
          status: 'sent',
          raw: sendRes,
        });
      } catch (err) {
        logger.error('Failed to store moved-number notice (fail-open)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return 'sent';
  } catch (err) {
    movedNoticeClaims.delete(to); // let the next message try again
    throw err;
  }
}

function extractStatusUpdate(body: any): { id: string; status: string; timestamp?: string; errorCode?: number; errorMessage?: string } | null {
  try {
    const st = body?.entry?.[0]?.changes?.[0]?.value?.statuses?.[0];
    if (!st?.id || !st?.status) return null;
    return {
      id: st.id,
      status: st.status,
      timestamp: st.timestamp,
      errorCode: st.errors?.[0]?.code,
      errorMessage: st.errors?.[0]?.message,
    };
  } catch {
    return null;
  }
}

function verifySignature(req: Request, res: Response, next: NextFunction) {
  // Allow disabling signature validation for testing
  if (process.env.WHATSAPP_SKIP_SIGNATURE_VALIDATION === 'true') {
    logger.warn('Signature validation DISABLED - this should only be used for testing!');
    return next();
  }

  const signature = req.headers['x-hub-signature-256'] as string | undefined;
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  const rawBody = (req as any).rawBody as string | undefined;

  const ok = validateWebhookSignature(rawBody, signature, appSecret);
  if (!ok) {
    logger.warn('Invalid webhook signature', { hasSignature: !!signature, hasAppSecret: !!appSecret, hasRawBody: !!rawBody });
    return res.status(401).json({ error: 'Invalid signature' });
  }
  next();
}

router.get(
  '/',
  (req: Request, res: Response) => {
    const mode = req.query['hub.mode'] as string | undefined;
    const challenge = req.query['hub.challenge'] as string | undefined;
    const token = req.query['hub.verify_token'] as string | undefined;

    const verifyToken = process.env.WEBHOOK_VERIFY_TOKEN;
    if (mode === 'subscribe' && validateWebhookToken(token, verifyToken)) {
      return res.status(200).send(challenge || '');
    }
    return res.status(403).send('Forbidden');
  }
);

router.post(
  '/',
  whatsappLimiter,
  verifySignature,
  asyncHandler(async (req: Request, res: Response) => {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
    const defaultPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

    if (!accessToken || !defaultPhoneNumberId) {
      return res.status(500).json({ error: 'WhatsApp credentials not configured' });
    }

    // The number that received the message; fall back to the live number.
    const receivingPhoneNumberId = getReceivingPhoneNumberId(req.body);
    const phoneNumberId = receivingPhoneNumberId || defaultPhoneNumberId;
    // Sent to the retired 0312 (or any number that is not the live one): store it, but
    // reply with nothing except the "we moved" notice.
    const isRetiredNumber = !!receivingPhoneNumberId && receivingPhoneNumberId !== defaultPhoneNumberId;

    // Status updates (delivery/read) do not include `messages[]`
    const statusUpdate = extractStatusUpdate(req.body);
    if (statusUpdate) {
      try {
        await updateMessageStatus(statusUpdate.id, statusUpdate.status);
        if (statusUpdate.status === 'failed') {
          logger.warn('WhatsApp message delivery FAILED', {
            id: statusUpdate.id,
            errorCode: statusUpdate.errorCode,
            errorMessage: statusUpdate.errorMessage,
          });
        }
      } catch (err) {
        logger.error('Failed to update WhatsApp message status (fail-open)', {
          err: err instanceof Error ? err.message : String(err),
          id: statusUpdate.id,
          status: statusUpdate.status,
        });
      }
      return res.status(200).json({ status: 'status_update' });
    }

    const messageData = extractMessageData(req.body);
    if (!messageData) {
      // No message in webhook (could be status update, etc.) - just acknowledge
      logger.info('Webhook received without message (likely status update)', {
        hasEntry: !!req.body?.entry,
        hasChanges: !!req.body?.entry?.[0]?.changes?.[0],
      });
      return res.status(200).json({ status: 'no_message' });
    }

    // Apply idempotency check only for actual messages
    const wamid = messageData.wamid;
    if (!wamid) {
      // Fail-open: acknowledge to Meta to avoid retries
      logger.warn('Webhook message missing ID (fail-open)');
      return res.status(200).json({ status: 'missing_message_id' });
    }

    // Manual idempotency check
    const idempotencyKey = `whatsapp_${wamid}`;
    // TODO: Check Redis or database for duplicate wamid
    // For now, proceed (idempotency will be handled by database unique constraint)

    if (messageData.bridgeMetadata) {
      logger.info('Detected Falisha bridge metadata on inbound WhatsApp media', {
        wamid: messageData.wamid,
        forwardedBy: messageData.bridgeMetadata.forwardedByPhone,
        originalSender: messageData.bridgeMetadata.originalSenderPhone,
        bridgeAccountId: messageData.bridgeMetadata.bridgeAccountId,
        originalMessageId: messageData.bridgeMetadata.originalMessageId,
      });
    }

    // Create inbox message (legacy inbox manager)
    let inboxMessage: any = null;
    try {
      inboxMessage = await createInboxMessage({
        source: 'whatsapp',
        externalMessageId: messageData.wamid,
        payload: messageData,
        status: 'pending',
        receivedAt: messageData.timestamp ? new Date(parseInt(messageData.timestamp, 10) * 1000).toISOString() : undefined,
      });
    } catch (err) {
      // Duplicate is expected on retries; fail-open and acknowledge.
      if (err instanceof AppError && err.type === ErrorType.DUPLICATE) {
        logger.info('Duplicate inbox message (idempotent)', { wamid: messageData.wamid });
        return res.status(200).json({ status: 'duplicate' });
      }
      logger.error('Failed to create inbox message (fail-open)', { err: err instanceof Error ? err.message : String(err) });
      inboxMessage = null;
    }

    // Record in WhatsApp inbox tables
    const preview =
      messageData.bridgeMetadata
        ? `[FALISHA_BRIDGE] ${messageData.bridgeMetadata.bridgeLabel || messageData.bridgeMetadata.bridgeAccountId || 'bridge'} <= ${messageData.bridgeMetadata.originalSenderPhone || messageData.bridgeMetadata.originalSender || 'unknown'}`
        : typeof messageData.text === 'string' && messageData.text.trim()
        ? messageData.text.trim()
        : messageData.type
          ? `[${messageData.type}]`
          : '';

    const receivedAt = messageData.timestamp ? new Date(parseInt(messageData.timestamp, 10) * 1000) : new Date();
    const effectiveFrom = messageData.effectiveFrom || messageData.from;

    let conversationForReply: { id: string; phone_number: string; reply_mode: 'ai' | 'human' } | null = null;
    let inboundRowId: string | null = null;
    if (effectiveFrom) {
      try {
        const recorded = await recordInboundMessage({
          phoneNumber: effectiveFrom,
        toPhoneNumberId: phoneNumberId,
        metaMessageId: messageData.wamid,
        bodyPreview: preview,
        messageType: messageData.type,
        raw: messageData.raw,
        media: messageData.mediaId
          ? { mediaId: messageData.mediaId, mimeType: messageData.mimeType, fileName: messageData.fileName }
          : undefined,
          receivedAt,
        });
        if (recorded.duplicated) {
          logger.info('Duplicate WhatsApp message (idempotent)', { wamid: messageData.wamid });
          return res.status(200).json({ status: 'duplicate' });
        }
        conversationForReply = recorded.conversation;
        inboundRowId = recorded.message?.id ?? null;
        // Phone alert for staff (Falisha Manpower Enterprises app). Not for the retired number or bridge
        // forwards: staff cannot reply to those from the live number.
        if (!isRetiredNumber && !messageData.bridgeMetadata) {
          notifyStaffOfInboundWhatsApp({
            conversationId: recorded.conversation.id,
            senderName: recorded.conversation.display_name,
            phoneNumber: recorded.conversation.phone_number,
            preview,
            replyMode: recorded.conversation.reply_mode,
          }).catch((err) =>
            logger.warn('Staff WhatsApp alert failed (non-fatal)', { err: err instanceof Error ? err.message : String(err) }),
          );
        }
      } catch (err) {
        logger.error('Failed to record inbound WhatsApp message (fail-open)', {
          err: err instanceof Error ? err.message : String(err),
          wamid: messageData.wamid,
          effectiveFrom,
        });
      }
    } else {
      logger.warn('WhatsApp webhook message missing effective sender number (skip storing conversation)', { wamid: messageData.wamid });
    }

    const notifyMovedNumber = async () => {
      // Only the person who actually wrote to the retired number has an open window there.
      if (!messageData.from || messageData.bridgeMetadata) return;
      try {
        const result = await sendMovedNotice({
          retiredPhoneNumberId: phoneNumberId,
          accessToken,
          to: messageData.from,
          conversationId: conversationForReply?.id ?? null,
        });
        logger.info('Message to retired WhatsApp number', { to: messageData.from, notice: result });
      } catch (err) {
        logger.warn('Failed to send moved-number notice (non-fatal)', {
          err: err instanceof Error ? err.message : String(err),
          to: messageData.from,
        });
      }
    };

    const unsupportedFileExtension = getUnsupportedWhatsAppFileExtension(messageData.fileName);
    if (messageData.mediaId && effectiveFrom && unsupportedFileExtension) {
      const unsupportedReply = unsupportedFileExtension === '.lnk'
        ? 'You sent Windows shortcut files, not actual CVs. Please send the CV and passport in one PDF or Word file.'
        : 'You sent an unsupported file type. Please send the CV and passport in one PDF or Word file.';

      if (inboxMessage?.id) {
        try {
          const db = supabaseAdminClient();
          await db.from('inbox_messages').update({ status: 'processed' }).eq('id', inboxMessage.id);
        } catch {
          // Non-fatal: acknowledgement to Meta is more important than this status update.
        }
      }

      if (isRetiredNumber) {
        await notifyMovedNumber();
      } else {
        try {
          await sendMessage(phoneNumberId, accessToken, effectiveFrom, unsupportedReply);
        } catch (err) {
          logger.warn('Failed to send unsupported-file WhatsApp reply', {
            err: err instanceof Error ? err.message : String(err),
            to: effectiveFrom,
            fileName: messageData.fileName,
            extension: unsupportedFileExtension,
          });
        }
      }

      logger.info('Skipped unsupported WhatsApp upload before queueing', {
        wamid: messageData.wamid,
        from: effectiveFrom,
        fileName: messageData.fileName,
        extension: unsupportedFileExtension,
      });

      return res.status(200).json({ status: 'unsupported_media', extension: unsupportedFileExtension });
    }

    // Handle media asynchronously (webhook must ACK quickly)
    if (messageData.mediaId && inboxMessage?.id && effectiveFrom) {
      try {
        const mediaJobId = `whatsapp-media:${messageData.wamid}:${messageData.mediaId}`;
        const isInternal = isInternalNumber(effectiveFrom);
        await whatsappMediaQueue.add(
          'process',
          {
            inboxMessageId: inboxMessage.id,
            wamid: messageData.wamid,
            fromPhone: effectiveFrom,
            mediaId: messageData.mediaId,
            mimeType: messageData.mimeType,
            fileName: messageData.fileName,
            receivedAt: receivedAt.toISOString(),
            source: messageData.bridgeMetadata
              ? 'whatsapp_bridge'
              : isInternal
                ? 'internal_whatsapp_upload'
                : 'whatsapp',
          },
          {
            jobId: mediaJobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: 200,
            removeOnFail: 200,
          }
        );
      } catch (err) {
        logger.error('Failed to enqueue WhatsApp media processing (fail-open)', {
          err: err instanceof Error ? err.message : String(err),
          wamid: messageData.wamid,
          mediaId: messageData.mediaId,
        });
      }
    }

    // ── Retired number early exit — stored and CVs queued above; only the moved notice goes out ──
    if (isRetiredNumber) {
      await notifyMovedNumber();
      if (!messageData.mediaId && inboxMessage?.id) {
        try {
          const db = supabaseAdminClient();
          await db.from('inbox_messages').update({ status: 'processed' }).eq('id', inboxMessage.id);
        } catch { /* non-fatal */ }
      }
      return res.status(200).json({ status: 'retired_number' });
    }

    // ── Internal number early exit — no AI, no bot, just process + optional confirm ──
    if (effectiveFrom && isInternalNumber(effectiveFrom)) {
      if (messageData.mediaId) {
        // Attachment already queued above — send confirmation receipt
        const confirmMsg =
          '\u2705 *Document Received*\nYour document has been successfully received and processed.\nThe candidate record has been updated in the system.\n\u2014 Falisha Manpower Enterprises Automation';
        try {
          await sendMessage(phoneNumberId, accessToken, effectiveFrom, confirmMsg);
          logger.info('Sent internal upload confirmation', { to: effectiveFrom });
        } catch (err) {
          logger.warn('Failed to send internal confirmation (non-fatal)', {
            err: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        // Text-only from internal number — no reply, mark processed silently
        if (inboxMessage?.id) {
          try {
            const db = supabaseAdminClient();
            await db.from('inbox_messages').update({ status: 'processed' }).eq('id', inboxMessage.id);
          } catch { /* non-fatal */ }
        }
        logger.info('Text-only from internal number — ignored silently', { from: effectiveFrom });
      }
      return res.status(200).json({ status: 'internal_number' });
    }

    // ── Developer number auto-reset — ensure AI/bot always responds ──────────────
    // If a dev/tester number somehow got stuck in human takeover mode, reset it
    // transparently so they can keep testing all bot flows without needing a DB fix.
    if (effectiveFrom && isDeveloperNumber(effectiveFrom) && conversationForReply?.reply_mode !== 'ai') {
      try {
        const db = supabaseAdminClient();
        await db
          .from('whatsapp_conversations')
          .update({ reply_mode: 'ai', taken_over_by: null, taken_over_at: null })
          .eq('phone_number', effectiveFrom);
        if (conversationForReply) conversationForReply.reply_mode = 'ai';
        logger.info('Auto-reset developer number conversation to AI mode', { from: effectiveFrom });
      } catch (err) {
        logger.warn('Failed to auto-reset dev number (non-fatal)', { err: err instanceof Error ? err.message : String(err) });
      }
    }

    // ── WhatsApp Bot intercept (text, interactive buttons/lists, and media in active flows) ──
    // Called BEFORE the AI reply so the bot can handle any message type.
    // Returns true → skip AI reply entirely.
    // Live assistant: no button menus at all (owner, 7 Dec 2026). Ayesha answers every message,
    // including taps on menu buttons sent before the switch.
    const assistantLive = assistantMode() === 'live';
    let botHandledMessage = false;
    if (effectiveFrom && conversationForReply?.reply_mode === 'ai' && !assistantLive) {
      const { id: interactiveId, title: interactiveTitle } = extractInteractiveData(req.body);
      const rawText = messageData.type === 'interactive'
        ? interactiveTitle
        : (messageData.text ?? '');
      const botIncoming: BotIncoming = {
        type: messageData.type === 'interactive'
          ? 'interactive'
          : messageData.mediaId
            ? 'media'
            : messageData.type === 'text'
              ? 'text'
              : 'other',
        text: rawText.toLowerCase().trim(),
        rawText,
        interactiveId,
        interactiveTitle,
        hasMedia: !!messageData.mediaId,
        mediaType: messageData.type ?? '',
        mediaId: messageData.mediaId ?? '',
        mimeType: messageData.mimeType ?? '',
        fileName: messageData.fileName ?? '',
        inboxMessageId: inboxMessage?.id ?? null,
        conversationId: conversationForReply?.id ?? null,
      };

      try {
        botHandledMessage = await handleBotMessageFrom({
          from: effectiveFrom,
          phoneNumberId,
          accessToken,
          incoming: botIncoming,
        });
        if (botHandledMessage) {
          return res.status(200).json({ status: 'bot_handled' });
        }
      } catch (botErr) {
        logger.error('Bot handler error (fail-open)', {
          err: botErr instanceof Error ? botErr.message : String(botErr),
          from: messageData.from,
        });
        // Fall through to AI reply
      }
    }

    // ── Automatic reply: one per customer turn ───────────────────────────────
    // Text and files the bot did not handle go to the turn queue: it waits a few seconds for
    // the rest of a burst, then answers everything at once (files get an acknowledgement).
    // Nothing slow happens here any more, so Meta gets its 200 straight away.
    const REPLYABLE_TYPES = new Set(['text', 'document', 'image', 'audio', 'voice', 'video']);
    if (assistantLive) ['interactive', 'button', 'unsupported'].forEach((t) => REPLYABLE_TYPES.add(t));
    const isReplyable = REPLYABLE_TYPES.has(String(messageData.type || '')) && (messageData.type !== 'text' || !!String(messageData.text || '').trim());
    if (
      !botHandledMessage &&
      conversationForReply?.reply_mode === 'ai' &&
      conversationForReply.id &&
      !messageData.bridgeMetadata &&
      isReplyable
    ) {
      try {
        const how = await scheduleWhatsAppTurn({
          conversationId: conversationForReply.id,
          anchorMessageId: inboundRowId,
          phoneNumberId,
        });
        logger.info('WhatsApp turn scheduled', { conversationId: conversationForReply.id, how, type: messageData.type });
      } catch (error) {
        logger.error('Failed to schedule WhatsApp turn', {
          error: error instanceof Error ? error.message : 'Unknown error',
          conversationId: conversationForReply.id,
        });
      }
    }


    res.status(200).json({ status: 'received', id: inboxMessage?.id ?? null });

    // Mark text-only (no-media) legacy inbox_messages as processed immediately.
    // Media messages are marked 'processed' by whatsappMediaWorker after download.
    // Without this, every text message stays 'pending' in the legacy table forever.
    if (!messageData.mediaId && inboxMessage?.id) {
      try {
        const db = supabaseAdminClient();
        await db.from('inbox_messages').update({ status: 'processed' }).eq('id', inboxMessage.id);
      } catch (err) {
        // Non-fatal — legacy table cleanup only
        logger.warn('Failed to mark text inbox_message as processed (non-fatal)', {
          inboxMessageId: inboxMessage.id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  })
);

export default router;
