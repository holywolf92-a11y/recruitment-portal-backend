import { Router, Response } from 'express';
import fs from 'fs';
import os from 'os';
import multer from 'multer';
import { asyncHandler } from '../utils/errorHandling';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import {
  ensureHumanModeForSending,
  getMessagingWindow,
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
  setConversationContactTypeByStaff,
} from '../services/whatsappInboxService';
import { sendMessage, sendTemplateMessage } from '../services/whatsappService';
import {
  MAX_UPLOAD_BYTES,
  classifyOutgoingMedia,
  convertToVoiceNote,
  convertToWhatsAppVideo,
  type MediaPlan,
  safeFileName,
  sendMediaMessage,
  storeOutboundMediaCopy,
  uploadMediaToWhatsApp,
} from '../services/whatsappMediaService';
import { buildTemplateSend, findInboxTemplate, listInboxTemplates } from '../services/whatsappTemplateService';

// Uploads go to a temp file on disk (never held in memory) and are deleted after sending.
const mediaUpload = multer({ dest: os.tmpdir(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10 } });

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

// Whether free-form messages can be sent to this chat (WhatsApp's 24-hour window).
router.get(
  '/conversations/:id/window',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const conversation = await getConversation(req.params.id);
    res.json(await getMessagingWindow(conversation.id, process.env.WHATSAPP_PHONE_NUMBER_ID));
  })
);

// Message templates of the live number's business account, with the fields each one needs.
router.get(
  '/templates',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    res.json({ templates: await listInboxTemplates({ refresh: req.query.refresh === '1' }) });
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

// Who the chat is with (Employers / Agencies filters). Body: { type: "employer" | … | null }.
router.patch(
  '/conversations/:id/type',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const raw = req.body?.type;
    const type = raw === null || raw === '' || raw === undefined ? null : String(raw);
    const updated = await setConversationContactTypeByStaff(req.params.id, type, req.user!.id);
    const [withFavorite] = await markFavorites([updated], req.user?.id);
    res.json(withFavorite);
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

    const { templateName, language, components, values } = req.body ?? {};
    if (!templateName || typeof templateName !== 'string') {
      return res.status(400).json({ error: 'templateName is required' });
    }
    const languageCode = typeof language === 'string' && language.trim() ? language : 'en_US';

    // From the template picker: the template is looked up and its fields filled in here.
    let prepared: ReturnType<typeof buildTemplateSend> | null = null;
    if (!Array.isArray(components)) {
      const template = await findInboxTemplate(templateName, languageCode);
      if (!template) return res.status(404).json({ error: 'Template not found on the WhatsApp account' });
      prepared = buildTemplateSend(template, values && typeof values === 'object' ? values : {});
    }

    const conversation = await getConversation(req.params.id);
    await ensureHumanModeForSending(conversation.id, req.user!.id);

    const sendRes = await sendTemplateMessage(phoneNumberId, accessToken, conversation.phone_number, {
      name: templateName,
      language: languageCode,
      components: prepared ? (prepared.components.length ? prepared.components : undefined) : components,
    });

    const metaMessageId = sendRes?.messages?.[0]?.id ?? null;

    const stored = await recordTemplateMessage({
      conversationId: conversation.id,
      fromNumberId: phoneNumberId,
      toPhoneNumber: conversation.phone_number,
      templateName,
      language: languageCode,
      text: prepared?.text,
      preview: prepared?.preview,
      metaMessageId: metaMessageId ?? undefined,
      status: 'sent',
      raw: prepared
        ? { kind: 'staff_template', language: languageCode, values: prepared.values, buttons: prepared.buttons, response: sendRes }
        : sendRes,
      sentByUserId: req.user!.id,
    });

    res.status(201).json({ ok: true, message: stored.message });
  })
);

// Photo, video, voice note or document from the inbox. Form fields: file, caption?,
// kind=voice (a voice note recorded in the inbox).
router.post(
  '/conversations/:id/send-media',
  (req, res, next) => {
    mediaUpload.single('file')(req, res, (err: any) => {
      if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is too large: WhatsApp allows up to 100 MB.' });
      if (err) return next(err);
      next();
    });
  },
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    const tempFiles = file ? [file.path] : [];
    try {
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
      if (!accessToken || !phoneNumberId) {
        return res.status(500).json({ error: 'WhatsApp credentials not configured' });
      }
      if (!file) return res.status(400).json({ error: 'file is required' });

      const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim().slice(0, 1024) : '';
      const isVoice = req.body?.kind === 'voice';

      const conversation = await getConversation(req.params.id);
      await ensureHumanModeForSending(conversation.id, req.user!.id);
      const withinWindow = await isWithin24HourWindow(conversation.id, phoneNumberId);
      if (!withinWindow) {
        return res.status(400).json({ error: '24h_window_expired', require_template: true });
      }

      let filePath = file.path;
      let fileName = safeFileName(file.originalname, 'file');
      const plan: MediaPlan = isVoice
        ? { type: 'audio', mime: 'audio/ogg', convert: 'voice' }
        : classifyOutgoingMedia({ mime: file.mimetype, size: file.size, fileName });
      if (plan.convert === 'voice') {
        filePath = await convertToVoiceNote(file.path);
        tempFiles.push(filePath);
        fileName = isVoice ? `voice-note-${Date.now()}.ogg` : fileName.replace(/.[^.]*$/, '') + '.ogg';
      } else if (plan.convert === 'video') {
        filePath = await convertToWhatsAppVideo(file.path);
        tempFiles.push(filePath);
        fileName = fileName.replace(/.[^.]*$/, '') + '.mp4';
      }

      const mediaId = await uploadMediaToWhatsApp({ phoneNumberId, accessToken, filePath, mime: plan.mime, fileName });
      const sendRes = await sendMediaMessage({
        phoneNumberId,
        accessToken,
        to: conversation.phone_number,
        type: plan.type,
        mediaId,
        caption: caption || undefined,
        fileName,
      });
      const copy = await storeOutboundMediaCopy({ conversationId: conversation.id, filePath, mime: plan.mime, fileName });

      const stored = await recordOutboundMessage({
        conversationId: conversation.id,
        direction: 'outbound',
        fromNumberId: phoneNumberId,
        toPhoneNumber: conversation.phone_number,
        body: caption || `[${plan.type}]`,
        metaMessageId: sendRes?.messages?.[0]?.id ?? undefined,
        status: 'sent',
        raw: {
          kind: 'staff_media',
          voice: isVoice || undefined,
          storage_bucket: copy?.bucket ?? null,
          storage_path: copy?.path ?? null,
          response: sendRes,
        },
        sentByUserId: req.user!.id,
        messageType: plan.type,
        mediaId,
        mimeType: plan.mime,
        fileName,
      });

      res.status(201).json({ ok: true, message: stored.message, sentAs: plan.type });
    } finally {
      for (const p of tempFiles) fs.promises.unlink(p).catch(() => {});
    }
  })
);

export default router;
