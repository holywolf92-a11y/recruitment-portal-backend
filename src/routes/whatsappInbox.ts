import { Router, Response } from 'express';
import { asyncHandler } from '../utils/errorHandling';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import {
  ensureHumanModeForSending,
  isWithin24HourWindow,
  listConversations,
  listMessages,
  markConversationRead,
  returnConversationToAI,
  takeOverConversation,
  recordOutboundMessage,
  recordTemplateMessage,
  getConversation,
  getMessageMediaUrl,
  countWaitingConversations,
  countConversationFilters,
  markFavorites,
  parseConversationFilter,
  setConversationFavorite,
} from '../services/whatsappInboxService';
import { sendMessage, sendTemplateMessage } from '../services/whatsappService';

const router = Router();

router.use(authenticate);
router.use(requireRole('admin', 'manager', 'recruiter'));

function intParam(value: unknown): number | undefined {
  const n = parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : undefined;
}

router.get(
  '/conversations',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const result = await listConversations({
      limit: intParam(req.query.limit),
      offset: intParam(req.query.offset),
      search,
      filter: parseConversationFilter(req.query.filter),
      userId: req.user?.id,
    });
    res.json(result);
  })
);

router.get(
  '/waiting-count',
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    res.json({ count: await countWaitingConversations() });
  })
);

router.get(
  '/filter-counts',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    res.json(await countConversationFilters(req.user?.id));
  })
);

router.get(
  '/conversations/:id',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const conversation = await getConversation(req.params.id);
    const [withFavorite] = await markFavorites([conversation], req.user?.id);
    res.json(withFavorite);
  })
);

// Star / unstar a chat for the signed-in staff member (the "Favorites" filter).
router.post(
  '/conversations/:id/favorite',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const conversation = await getConversation(req.params.id);
    res.json(await setConversationFavorite(req.user!.id, conversation.id, true));
  })
);

router.delete(
  '/conversations/:id/favorite',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    res.json(await setConversationFavorite(req.user!.id, req.params.id, false));
  })
);

router.get(
  '/conversations/:id/messages',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const before = typeof req.query.before === 'string' ? req.query.before : undefined;
    const result = await listMessages(req.params.id, { limit: intParam(req.query.limit), before });
    res.json(result);
  })
);

router.get(
  '/messages/:messageId/media-url',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const result = await getMessageMediaUrl(req.params.messageId);
    res.json(result);
  })
);

router.post(
  '/conversations/:id/mark-read',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const updated = await markConversationRead(req.params.id);
    res.json(updated);
  })
);

router.post(
  '/conversations/:id/takeover',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const updated = await takeOverConversation(req.params.id, req.user!.id);
    res.json(updated);
  })
);

router.post(
  '/conversations/:id/return-to-ai',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const updated = await returnConversationToAI(req.params.id);
    res.json(updated);
  })
);

router.post(
  '/conversations/:id/send-text',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
    // Staff replies always go out from the live number (+92 330 0491387), never the retired 0312.
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

    if (!accessToken || !phoneNumberId) {
      return res.status(500).json({ error: 'WhatsApp credentials not configured' });
    }

    const { text } = req.body ?? {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'text is required' });
    }

    const conversation = await getConversation(req.params.id);
    await ensureHumanModeForSending(conversation.id, req.user!.id);

    // The 24h window is per business number: it only counts messages sent to the live number.
    const withinWindow = await isWithin24HourWindow(conversation.id, phoneNumberId);
    if (!withinWindow) {
      return res.status(400).json({ error: '24h_window_expired', require_template: true });
    }

    const sendRes = await sendMessage(phoneNumberId, accessToken, conversation.phone_number, text);
    const metaMessageId = sendRes?.messages?.[0]?.id ?? null;

    const stored = await recordOutboundMessage({
      conversationId: conversation.id,
      direction: 'outbound',
      fromNumberId: phoneNumberId,
      toPhoneNumber: conversation.phone_number,
      body: text,
      metaMessageId: metaMessageId ?? undefined,
      status: 'sent',
      raw: sendRes,
      sentByUserId: req.user!.id,
    });

    res.status(201).json({ ok: true, message: stored.message });
  })
);

router.post(
  '/conversations/:id/send-template',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

    if (!accessToken || !phoneNumberId) {
      return res.status(500).json({ error: 'WhatsApp credentials not configured' });
    }

    const { templateName, language, components } = req.body ?? {};
    if (!templateName || typeof templateName !== 'string') {
      return res.status(400).json({ error: 'templateName is required' });
    }
    const languageCode = typeof language === 'string' && language.trim() ? language : 'en_US';

    const conversation = await getConversation(req.params.id);
    await ensureHumanModeForSending(conversation.id, req.user!.id);

    const sendRes = await sendTemplateMessage(phoneNumberId, accessToken, conversation.phone_number, {
      name: templateName,
      language: languageCode,
      components: Array.isArray(components) ? components : undefined,
    });

    const metaMessageId = sendRes?.messages?.[0]?.id ?? null;

    const stored = await recordTemplateMessage({
      conversationId: conversation.id,
      fromNumberId: phoneNumberId,
      toPhoneNumber: conversation.phone_number,
      templateName,
      language: languageCode,
      metaMessageId: metaMessageId ?? undefined,
      status: 'sent',
      raw: sendRes,
      sentByUserId: req.user!.id,
    });

    res.status(201).json({ ok: true, message: stored.message });
  })
);

export default router;
