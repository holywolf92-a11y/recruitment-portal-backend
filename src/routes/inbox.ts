import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/errorHandling';
import { supabaseAdminClient } from '../config/database';
import {
  createInboxMessage,
  deleteInboxMessage,
  getInboxMessageById,
  listInboxMessages,
  updateInboxMessage
} from '../services/inboxService';
import {
  createAttachment,
  deleteAttachment,
  listAttachmentsForMessage,
  getAttachmentById,
  enqueueCvParsingJobForAttachment,
} from '../services/inboxAttachmentService';
import { cvParsingQueue } from '../config/queue';
import { ParsingJobsService } from '../services/parsingJobsService';
import { authenticate } from '../middleware/auth';
import { holdsOtherPeople } from '../services/samePersonProfile';
import { isWordFile } from '../services/wordCv';
import { findCvRepeats, type CvEntry, type RepeatInfo } from '../utils/cvInboxRepeats';
import { requireRole } from '../middleware/rbac';

const router = Router();

// Every CV Inbox route needs a signed-in staff user. These routes expose
// candidate CVs and contact details, and process/retry run paid OpenAI and
// Google Vision parses, so they must never be reachable anonymously.
// `authenticate` accepts the portal's Supabase JWT as well as `fal_ext_`
// personal API tokens (for scripts and other machine callers). Partners,
// candidates and employers get 403.
router.use(authenticate);
router.use(requireRole('admin', 'manager', 'recruiter'));

function chunkArray<T>(arr: T[], size: number): T[][] {
  if (size <= 0) return [arr];
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

const CV_INBOX_KINDS =
  'attachment_kind.eq.cv,attachment_kind.eq.unknown,attachment_type.eq.cv,attachment_type.is.null,parsing_status.eq.needs_review';

/**
 * Looks up every CV Inbox entry of the people on this page, including ones older than the chosen
 * period, so a CV that came before is recognised. The list still loads if this lookup fails.
 */
async function loadCvRepeats(db: ReturnType<typeof supabaseAdminClient>, candidateIds: string[]): Promise<Map<string, RepeatInfo>> {
  try {
    const chunks = chunkArray([...new Set(candidateIds)], 80);
    const profileLookups = chunks.map((chunk) => db.from('candidates').select('id, name, passport_normalized').in('id', chunk));
    const lookups = chunks.flatMap((chunk) =>
      ['candidate_id', 'linked_candidate_id'].map((column) =>
        db
          .from('inbox_attachments')
          .select('id, file_name, mime_type, document_type, candidate_id, linked_candidate_id, sha256, created_at, inbox_messages(source)')
          .in(column, chunk)
          .or(CV_INBOX_KINDS)
          .order('created_at', { ascending: false })
          .limit(1000)
      )
    );
    const entries: CvEntry[] = [];
    for (const { data, error } of await Promise.all(lookups)) {
      if (error) throw new Error(error.message);
      for (const row of (data as any[]) || []) {
        if (isAllowedCvInboxMime({ mimeType: row.mime_type, fileName: row.file_name, source: row.inbox_messages?.source })) entries.push(row);
      }
    }
    // Several files on a mixed-up profile are different people, not repeats.
    const mixedUp = new Set<string>();
    for (const { data, error } of await Promise.all(profileLookups)) {
      if (error) throw new Error(error.message);
      for (const profile of data || []) if (holdsOtherPeople(profile)) mixedUp.add(profile.id);
    }
    return findCvRepeats(entries.filter((e) => !mixedUp.has(e.candidate_id || e.linked_candidate_id || '')));
  } catch (err) {
    console.error('[CVInbox] Repeat lookup failed (non-fatal):', err instanceof Error ? err.message : err);
    return new Map();
  }
}

function isAllowedCvInboxMime(args: { mimeType?: string | null; fileName?: string | null; source?: string | null }): boolean {
  const mime = String(args.mimeType || '').toLowerCase();
  const fileName = String(args.fileName || '').toLowerCase();
  const source = String(args.source || '').toLowerCase();

  const isWhatsAppSource = source.startsWith('whatsapp');
  const looksLikePdf = mime === 'application/pdf' || fileName.endsWith('.pdf');

  // WhatsApp: PDF and Word files only.
  if (isWhatsAppSource) {
    return looksLikePdf || isWordFile(args.fileName, args.mimeType);
  }

  // Always allow real document CVs
  if (
    looksLikePdf ||
    mime === 'application/msword' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return true;
  }

  // Images are only allowed when uploaded manually from the web CV inbox.
  if (mime.startsWith('image/')) {
    return source === 'web';
  }

  // Everything else should not appear in CV Inbox (audio/video/other docs)
  return false;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function extractSenderName(payload: any): string | null {
  return firstNonEmptyString(
    payload?.sender_name,
    payload?.profile?.name,
    payload?.raw?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.profile?.name,
    payload?.raw?.contacts?.[0]?.profile?.name,
  );
}

function extractSenderContact(payload: any, source?: string): string | null {
  const direct = firstNonEmptyString(
    payload?.sender_contact,
    payload?.effectiveFrom,
    payload?.from,
    payload?.raw?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from,
    payload?.raw?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.wa_id,
    payload?.raw?.contacts?.[0]?.wa_id,
  );
  if (direct) return direct;

  if (source === 'gmail' || source === 'email' || source === 'hostinger-imap') {
    const fromRaw = firstNonEmptyString(payload?.from, payload?.sender_contact);
    if (!fromRaw) return null;
    const match = fromRaw.match(/<([^>]+)>/) || fromRaw.match(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
    return match?.[1] || match?.[0] || null;
  }

  return null;
}

function isWhatsAppLikeSource(source?: string): boolean {
  return source === 'whatsapp' || source === 'WhatsApp' || source === 'whatsapp_backfill_pdf';
}

function isForwardedWhatsAppPayload(payload: any): boolean {
  return payload?.context?.forwarded === true ||
    payload?.raw?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.context?.forwarded === true ||
    payload?.raw?.messages?.[0]?.context?.forwarded === true;
}

function parseJobOutput(job: any): any | null {
  const raw = job?.output ?? job?.result_json ?? null;
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function humanizeSkippedReason(skippedReason: string): string {
  switch (skippedReason) {
    case 'insufficient_candidate_signals':
      return 'Insufficient identity signals in the CV';
    case 'candidate_creation_failed':
      return 'Candidate was not created automatically. Manual review is required.';
    case 'duplicate_file_hash':
      return 'Duplicate CV file already linked to an existing candidate';
    case 'already_linked':
      return 'Already linked to an existing candidate';
    case 'pre_2024_cutoff':
      return 'Historical pre-2024 email import skipped by policy';
    case 'non_cv_attachment':
      return 'Attachment is not a CV';
    default:
      return skippedReason.replace(/_/g, ' ');
  }
}

/** Why a CV with the same CNIC / passport as an existing profile was not attached to it. */
function describeDuplicateOf(note: any): string | null {
  if (!note || typeof note !== 'object') return null;
  const id = String(note.match || 'ID number');
  const fields = Array.isArray(note.conflicting_fields)
    ? note.conflicting_fields.map((f: string) => String(f).replace(/_/g, ' ')).join(' and ')
    : '';
  switch (note.reason) {
    case 'deleted_profile':
      return `Same ${id} as a deleted candidate profile. Restore that profile to attach this CV, or review manually.`;
    case 'several_profiles':
      return `Same ${id} appears on ${Array.isArray(note.candidate_ids) ? note.candidate_ids.length : 'several'} candidate profiles. Review manually.`;
    case 'identity_conflict':
      return `Same ${id} as an existing candidate, but the ${fields || 'identity details'} differ. Check it is the same person before linking.`;
    default:
      return null;
  }
}

function deriveSenderContactNote(payload: any, source?: string): string | null {
  if (isWhatsAppLikeSource(source)) {
    return isForwardedWhatsAppPayload(payload)
      ? 'Sender WhatsApp number only. Forwarded message; not the candidate phone.'
      : 'Sender WhatsApp number only. Not stored as the candidate phone.';
  }

  if (source === 'gmail' || source === 'email' || source === 'hostinger-imap') {
    return 'Sender email only.';
  }

  return null;
}

function deriveReviewReason(args: {
  status: string;
  source?: string;
  payload: any;
  job?: any;
  hasCandidate: boolean;
}): string {
  const { status, source, payload, job, hasCandidate } = args;

  if (hasCandidate) {
    return 'Candidate created and linked';
  }

  if (status === 'queued') {
    return 'Waiting to be parsed';
  }

  if (status === 'processing') {
    return 'Parsing in progress';
  }

  if (status === 'error') {
    return firstNonEmptyString(job?.error_message, 'Parsing failed') || 'Parsing failed';
  }

  const jobOutput = parseJobOutput(job);
  const skippedReason = firstNonEmptyString(jobOutput?.skipped_reason, job?.skipped_reason);
  const duplicateText = describeDuplicateOf(jobOutput?.duplicate_of);
  if (skippedReason === 'candidate_creation_failed' && duplicateText) {
    return duplicateText;
  }
  if (skippedReason) {
    return humanizeSkippedReason(skippedReason);
  }

  if (isWhatsAppLikeSource(source) && isForwardedWhatsAppPayload(payload)) {
    return 'Forwarded WhatsApp CV. Sender contact below belongs to the sender, not the candidate.';
  }

  if (/duplicate/i.test(String(job?.error_message || ''))) {
    return 'Possible duplicate candidate or duplicate CV. Manual review required.';
  }

  if (isWhatsAppLikeSource(source)) {
    return 'No safe auto-link from WhatsApp. Review candidate identity manually.';
  }

  return 'Candidate was not created or auto-linked. Review identity details manually.';
}

// GET /cv-inbox/stats — accurate summary counts (2 DB queries, not N queries)
router.get(
  '/stats',
  asyncHandler(async (req: Request, res: Response) => {
    const since = req.query.since as string | undefined;
    const db = supabaseAdminClient();

    const docMimes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ];

    const baseCvOrNeedsReview = 'attachment_kind.eq.cv,attachment_kind.eq.unknown,attachment_type.eq.cv,attachment_type.is.null,parsing_status.eq.needs_review';

    // Total CV attachments
    // Include legacy `attachment_type=cv`, new `attachment_kind=cv` (WhatsApp flow often uses attachment_type=document)
    // and any explicitly defused/flagged rows (`parsing_status=needs_review`) so they show up for manual cleanup.
    let totalDocsQ = db
      .from('inbox_attachments')
      .select('id', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .in('mime_type', docMimes);
    if (since) totalDocsQ = totalDocsQ.gte('created_at', since);
    const { count: totalDocs } = await totalDocsQ;

    let totalWebImagesQ = db
      .from('inbox_attachments')
      .select('id, inbox_messages!inner(source)', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .ilike('mime_type', 'image/%')
      .eq('inbox_messages.source', 'web');
    if (since) totalWebImagesQ = totalWebImagesQ.gte('created_at', since);
    const { count: totalWebImages } = await totalWebImagesQ;

    const total = (totalDocs ?? 0) + (totalWebImages ?? 0);

    // Extracted (candidate linked)
    let extractedDocsQ = db
      .from('inbox_attachments')
      .select('id', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .in('mime_type', docMimes)
      .not('candidate_id', 'is', null);
    if (since) extractedDocsQ = extractedDocsQ.gte('created_at', since);
    const { count: extractedDocs } = await extractedDocsQ;

    let extractedWebImagesQ = db
      .from('inbox_attachments')
      .select('id, inbox_messages!inner(source)', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .ilike('mime_type', 'image/%')
      .eq('inbox_messages.source', 'web')
      .not('candidate_id', 'is', null);
    if (since) extractedWebImagesQ = extractedWebImagesQ.gte('created_at', since);
    const { count: extractedWebImages } = await extractedWebImagesQ;

    const extracted = (extractedDocs ?? 0) + (extractedWebImages ?? 0);

    // linked_candidate_id extracted (WhatsApp flow)
    let linkedDocsQ = db
      .from('inbox_attachments')
      .select('id', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .in('mime_type', docMimes)
      .is('candidate_id', null)
      .not('linked_candidate_id', 'is', null);
    if (since) linkedDocsQ = linkedDocsQ.gte('created_at', since);
    const { count: linkedDocs } = await linkedDocsQ;

    let linkedWebImagesQ = db
      .from('inbox_attachments')
      .select('id, inbox_messages!inner(source)', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .ilike('mime_type', 'image/%')
      .eq('inbox_messages.source', 'web')
      .is('candidate_id', null)
      .not('linked_candidate_id', 'is', null);
    if (since) linkedWebImagesQ = linkedWebImagesQ.gte('created_at', since);
    const { count: linkedWebImages } = await linkedWebImagesQ;

    const linked = (linkedDocs ?? 0) + (linkedWebImages ?? 0);

    const extractedTotal = (extracted ?? 0) + (linked ?? 0);
    const pending = (total ?? 0) - extractedTotal;

    // needs_review = parsing succeeded but no candidate could be created/linked
    let needsReviewDocsQ = db
      .from('inbox_attachments')
      .select('id', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .in('mime_type', docMimes)
      .is('candidate_id', null)
      .is('linked_candidate_id', null)
      .in('parsing_status', ['needs_review', 'extracted']);
    if (since) needsReviewDocsQ = needsReviewDocsQ.gte('created_at', since);
    const { count: needsReviewDocs } = await needsReviewDocsQ;

    let needsReviewWebImagesQ = db
      .from('inbox_attachments')
      .select('id, inbox_messages!inner(source)', { count: 'exact', head: true })
      .or(baseCvOrNeedsReview)
      .ilike('mime_type', 'image/%')
      .eq('inbox_messages.source', 'web')
      .is('candidate_id', null)
      .is('linked_candidate_id', null)
      .in('parsing_status', ['needs_review', 'extracted']);
    if (since) needsReviewWebImagesQ = needsReviewWebImagesQ.gte('created_at', since);
    const { count: needsReviewWebImages } = await needsReviewWebImagesQ;

    const needsReview = (needsReviewDocs ?? 0) + (needsReviewWebImages ?? 0);

    res.json({
      total,
      extracted: extractedTotal,
      pending,
      needs_review: needsReview,
    });
  })
);

// GET /cv-inbox/items — efficient single-page fetch (replaces N+1 calls from UI)
// Returns inbox_attachments joined with message info + latest parsing_job status in 2 queries
router.get(
  '/items',
  asyncHandler(async (req: Request, res: Response) => {
    const limit = Math.min(parseInt((req.query.limit as string) || '100', 10), 300);
    const offset = parseInt((req.query.offset as string) || '0', 10);
    const since = req.query.since as string | undefined;
    const source = req.query.source as string | undefined;

    const db = supabaseAdminClient();

    // Query 1: inbox_attachments + joined message info
    let query = db
      .from('inbox_attachments')
      .select(
        `id, file_name, mime_type, attachment_type, parsing_status,
         candidate_id, linked_candidate_id, inbox_message_id, created_at,
         inbox_messages(source, received_at, status, payload)`,
        { count: 'exact' }
      )
      .or(CV_INBOX_KINDS)
      // Audio/video WhatsApp messages are stored but cannot be parsed as CVs; exclude them from CV Inbox.
      .not('mime_type', 'ilike', 'audio/%')
      .not('mime_type', 'ilike', 'video/%')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (since) query = query.gte('created_at', since);

    const { data, error, count } = await query;
    if (error) throw new Error(error.message);

    const rows = (data as any[]) || [];
    const attachmentIds = rows.map((r) => r.id);

    // Query 2: latest parsing job per attachment (one batch query, not N)
    const jobMap: Record<string, any> = {};
    if (attachmentIds.length > 0) {
      // IMPORTANT: don't use one giant `.or(in.(...))` list — it can exceed URL limits and
      // silently fail. Chunk the lookup and fall back across schema variants.
      for (const chunk of chunkArray(attachmentIds, 80)) {
        const collected: any[] = [];

        // Variant A: inbox_attachment_id
        const resA = await db
          .from('parsing_jobs')
          .select('id,status,created_at,error_message,inbox_attachment_id')
          .in('inbox_attachment_id', chunk)
          .order('created_at', { ascending: false });
        if (!resA.error && resA.data) collected.push(...(resA.data as any[]));

        // Variant B: attachment_id
        const resB = await db
          .from('parsing_jobs')
          .select('id,status,created_at,error_message,attachment_id')
          .in('attachment_id', chunk)
          .order('created_at', { ascending: false });
        if (!resB.error && resB.data) collected.push(...(resB.data as any[]));

        // Build latest-by-attachment map (created_at desc ensured; keep first)
        for (const j of collected) {
          const aid = (j as any).inbox_attachment_id || (j as any).attachment_id;
          if (aid && !jobMap[aid]) {
            jobMap[aid] = { id: j.id, status: j.status, error_message: j.error_message };
          }
        }
      }
    }

    const repeats = await loadCvRepeats(db, rows.map((r) => r.candidate_id || r.linked_candidate_id).filter(Boolean));

    const items = rows
      // Optional source filter (applied in JS since nested resource filter varies by PG version)
      .filter((r) => !source || (r.inbox_messages as any)?.source === source)
      // Enforce inbox allow-list so WhatsApp can't clutter CV Inbox.
      .filter((r) => isAllowedCvInboxMime({ mimeType: r.mime_type, fileName: r.file_name, source: (r.inbox_messages as any)?.source }))
      .map((r) => {
        const msg = r.inbox_messages as any;
        const payload = msg?.payload || {};
        const job = jobMap[r.id];
        const resolvedCandidateId = r.candidate_id || r.linked_candidate_id;

        let status: string;
        if (resolvedCandidateId) {
          status = 'extracted';
        } else if (r.parsing_status === 'needs_review') {
          // Explicitly flagged by the worker — no candidate signals or creation failed
          status = 'needs_review';
        } else if (r.parsing_status === 'extracted') {
          // Parsing ran and finished but no candidate was ever linked — stuck, needs human
          status = 'needs_review';
        } else if (!job) {
          status = 'queued';
        } else if (job.status === 'extracted') {
          // Job finished but attachment has no candidate — also needs review
          status = 'needs_review';
        } else if (job.status === 'failed') {
          status = 'error';
        } else {
          status = job.status; // 'processing' | 'queued'
        }

        return {
          id: r.id,
          messageId: r.inbox_message_id,
          fileName: r.file_name || 'Attachment',
          mimeType: r.mime_type,
          candidateId: resolvedCandidateId || null,
          candidateCreated: !!resolvedCandidateId,
          jobId: job?.id || null,
          jobStatus: job?.status || null,
          jobError: job?.error_message || null,
          status,
          reviewReason: deriveReviewReason({
            status,
            source: msg?.source,
            payload,
            job,
            hasCandidate: !!resolvedCandidateId,
          }),
          source: msg?.source || 'unknown',
          receivedAt: msg?.received_at || r.created_at,
          senderName: extractSenderName(payload),
          senderContact: extractSenderContact(payload, msg?.source),
          senderContactNote: deriveSenderContactNote(payload, msg?.source),
          repeat: repeats.get(r.id) || null,
        };
      });

    res.json({ items, total: count ?? 0, limit, offset });
  })
);

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const { source, status, limit, offset } = req.query;
    const parsedLimit = limit ? parseInt(limit as string, 10) : undefined;
    const parsedOffset = offset ? parseInt(offset as string, 10) : undefined;

    const result = await listInboxMessages({
      source: source as string | undefined,
      status: status as string | undefined,
      limit: parsedLimit,
      offset: parsedOffset,
    });

    res.json(result);
  })
);

router.get(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const message = await getInboxMessageById(req.params.id);
    res.json(message);
  })
);

router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const { source, external_message_id, payload, status, received_at } = req.body ?? {};
    const message = await createInboxMessage({
      source,
      externalMessageId: external_message_id,
      payload,
      status,
      receivedAt: received_at,
    });
    res.status(201).json(message);
  })
);

router.patch(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const updated = await updateInboxMessage(req.params.id, {
      status: req.body?.status,
      payload: req.body?.payload,
    });
    res.json(updated);
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const deleted = await deleteInboxMessage(req.params.id);
    res.json(deleted);
  })
);

router.get(
  '/:id/attachments',
  asyncHandler(async (req: Request, res: Response) => {
    const attachments = await listAttachmentsForMessage(req.params.id);
    res.json(attachments);
  })
);

router.post(
  '/:id/attachments',
  asyncHandler(async (req: Request, res: Response) => {
    const { file_name, mime_type, storage_bucket, storage_path, attachment_type, candidate_id, linked_candidate_id, file_base64 } = req.body ?? {};
    if (!file_base64) {
      return res.status(400).json({ error: 'file_base64 is required' });
    }
    const buffer = Buffer.from(file_base64, 'base64');
    const attachment = await createAttachment({
      inboxMessageId: req.params.id,
      fileBuffer: buffer,
      fileName: file_name,
      mimeType: mime_type,
      attachmentType: attachment_type,
      storageBucket: storage_bucket,
      storagePath: storage_path,
      linkedCandidateId: linked_candidate_id ?? candidate_id,
    });
    
    const shouldEnqueue = attachment?.attachment_kind === 'cv' || isWordFile(attachment?.file_name, attachment?.mime_type);
    let jobInfo = null;
    
    if (shouldEnqueue) {
      try {
        jobInfo = await enqueueCvParsingJobForAttachment(attachment.id, { force: false, expiresInSeconds: 3600 });
      } catch (enqueueErr) {
        console.error(`[InboxAttachment] Failed to enqueue CV parsing for ${attachment.id}:`, enqueueErr);
        // Don't fail the upload - file is saved, user can retry parsing later
        jobInfo = null;
      }
    }

    res.status(200).json({
      attachment,
      job_id: jobInfo?.jobId ?? null,
      status: jobInfo?.status ?? null,
    });
  })
);

router.delete(
  '/attachments/:attachmentId',
  asyncHandler(async (req: Request, res: Response) => {
    const deleted = await deleteAttachment(req.params.attachmentId);
    res.json(deleted);
  })
);

// Download attachment: return signed URL redirect so the file is served directly
// from Supabase, not proxied through Railway (avoids egress charges).
router.get(
  '/:messageId/attachments/:attachmentId/download',
  asyncHandler(async (req: Request, res: Response) => {
    const attachment = await getAttachmentById(req.params.attachmentId);
    if (!attachment || !attachment.storage_path) {
      return res.status(404).json({ error: 'Attachment not found' });
    }
    const { supabaseAdminClient } = require('../config/database');
    const db = supabaseAdminClient();
    const bucket = attachment.storage_bucket || 'documents';
    const { data, error } = await db.storage.from(bucket).createSignedUrl(attachment.storage_path, 300);
    if (error || !data?.signedUrl) {
      return res.status(500).json({ error: 'Failed to generate download URL' });
    }
    // `?format=json` returns the signed URL instead of redirecting. The portal
    // needs this because this route requires an Authorization header, and a
    // plain <a href> navigation can't send one.
    if (String(req.query.format || '').toLowerCase() === 'json') {
      return res.json({ url: data.signedUrl, expires_in: 300 });
    }
    // 302 redirect — browser downloads directly from Supabase, zero Railway egress
    return res.redirect(302, data.signedUrl);
  })
);

// Trigger parsing job for an attachment
router.post(
  '/attachments/:attachmentId/process',
  asyncHandler(async (req: Request, res: Response) => {
    const { attachmentId } = req.params;
    
    // Validate attachmentId is a valid UUID
    if (!attachmentId || attachmentId === 'undefined' || attachmentId === 'null') {
      console.error(`[AttachmentProcess] Invalid attachmentId received: ${attachmentId}`);
      return res.status(400).json({ 
        error: 'Invalid attachment ID',
        message: 'Attachment ID must be a valid UUID' 
      });
    }
    
    const force = String((req.query as any)?.force ?? '').toLowerCase() === 'true' || String((req.query as any)?.force ?? '') === '1';
    console.log(`[AttachmentProcess] Starting for attachmentId=${attachmentId}`);
    const parsingJobs = new ParsingJobsService();

    let jobRow: { id: string } | null = null;

    try {
      // 1) Get attachment and generate signed URL
      console.log(`[AttachmentProcess] Fetching attachment ${attachmentId}...`);
      const attachment = await getAttachmentById(attachmentId);
      console.log(`[AttachmentProcess] Got attachment, creating job...`);
      const fileHash = attachment?.sha256 ?? null;

      // 2) Idempotency: if same attachment+hash already extracted, reuse job (unless forced)
      if (!force && fileHash) {
        console.log(`[AttachmentProcess] Checking for existing job with hash...`);
        const existing = await parsingJobs.findLatestExtractedForAttachment(attachmentId, fileHash);
        if (existing) {
          console.log(`[AttachmentProcess] Found existing job: ${existing.id}`);
          return res.json({ job_id: existing.id, status: 'extracted', reused: true });
        }
      }

      // 3) Create parsing job row
      console.log(`[AttachmentProcess] Creating new parsing job...`);
      const createdJobRow = await parsingJobs.createJob({ attachmentId, fileHash });
      jobRow = createdJobRow;
      console.log(`[AttachmentProcess] Created job: ${createdJobRow.id}`);

      // 4) Enqueue BullMQ job
      console.log(`[AttachmentProcess] Enqueueing to BullMQ...`);
      await cvParsingQueue.add(
        'parse',
        {
          jobId: createdJobRow.id,
          attachmentId,
          fileHash,
          force,
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 200,
          removeOnFail: 200,
        }
      );
      console.log(`[AttachmentProcess] Successfully queued job`);

      res.status(202).json({ job_id: createdJobRow.id, status: 'queued' });
    } catch (err) {
      // If we created the DB job but couldn't enqueue (e.g. Redis down), mark it failed
      // so the UI doesn't remain stuck on "Queued" forever.
      if (jobRow?.id) {
        try {
          await parsingJobs.setStatus(jobRow.id, 'failed', {
            result_json: {
              error: 'QUEUE_ENQUEUE_FAILED',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        } catch {
          // Best-effort only; original error still handled by asyncHandler.
        }
      }
      console.error(`[AttachmentProcess] Error:`, err instanceof Error ? err.message : String(err), err);
      throw err;  // Let asyncHandler deal with it
    }
  })
);

// Retry parsing job for an attachment (re-enqueue)
router.post(
  '/attachments/:attachmentId/retry',
  asyncHandler(async (req: Request, res: Response) => {
    const { attachmentId } = req.params;
    // Drop the previously-ignored `expiresInSeconds` argument — enqueueCvParsingJob
    // doesn't read it. Redis errors here now surface as 503 QUEUE_UNAVAILABLE
    // via the global errorHandler sniff instead of an opaque 500.
    const jobInfo = await enqueueCvParsingJobForAttachment(attachmentId, { force: true });
    res.status(202).json({ job_id: jobInfo.jobId, status: jobInfo.status });
  })
);

export default router;
