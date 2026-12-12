import { supabaseAdminClient } from '../config/database';
import { cvParsingQueue } from '../config/queue';
import { AppError, ErrorType, NotFoundError, createLogger } from '../utils/errorHandling';
import { hashFile } from '../utils/hashing';
import { memCreateAttachment, memListAttachmentsForMessage, memDeleteAttachment } from './inboxMemory';
import { DocumentClassifier } from './documentClassifier';
import { enqueueDocumentLink } from '../queues/documentLinkQueue';
import { ParsingJobsService } from './parsingJobsService';
import { isWordFile } from './wordCv';

const logger = createLogger('InboxAttachmentService');

function isPdfAttachmentForCvParsing(args: { mimeType?: string | null; fileName?: string | null }): boolean {
  const mimeType = String(args.mimeType || '').toLowerCase().split(';')[0].trim();
  const fileName = String(args.fileName || '').toLowerCase().trim();
  return mimeType === 'application/pdf' || fileName.endsWith('.pdf');
}

export interface InboxAttachmentCreateInput {
  inboxMessageId: string;
  fileBuffer: Buffer;
  fileName: string;
  mimeType?: string;
  attachmentType?: string; // e.g., cv, document, form
  storageBucket: string;
  storagePath: string;
  candidateId?: string;
  linkedCandidateId?: string;
  messageSubject?: string; // For classification
  messageSource?: string; // gmail, whatsapp, web
  whatsappWamid?: string;
  whatsappMediaId?: string;
}

export async function createAttachment(input: InboxAttachmentCreateInput) {
  if (!input.inboxMessageId) throw new AppError('inboxMessageId is required', ErrorType.VALIDATION, 400);
  if (!input.fileBuffer || input.fileBuffer.length === 0) throw new AppError('fileBuffer is required', ErrorType.VALIDATION, 400);
  if (!input.fileName) throw new AppError('fileName is required', ErrorType.VALIDATION, 400);
  if (!input.storageBucket) throw new AppError('storageBucket is required', ErrorType.VALIDATION, 400);
  if (!input.storagePath) throw new AppError('storagePath is required', ErrorType.VALIDATION, 400);

  const sha256 = hashFile(input.fileBuffer);
  
  // Classify attachment automatically
  const classification = DocumentClassifier.classify(
    input.fileName,
    input.messageSubject,
    input.mimeType,
    input.fileBuffer
  );
  
  // Extract metadata hints from filename
  const metadata = DocumentClassifier.extractMetadataFromFilename(input.fileName);
  
  // Determine storage path based on classification
  let finalStoragePath = input.storagePath;
  if (classification.attachmentKind === 'document' || classification.attachmentKind === 'unknown') {
    // WhatsApp identity-first rule: preserve explicit raw storage paths.
    // For other sources, default to unmatched_documents for later linking.
    const source = input.messageSource || 'web';
    // Sources we trust to have already picked a meaningful storage path:
    // - WhatsApp raw media (identity-first rule)
    // - rozeegpt extension uploads (sha256-deterministic, per-user audit path)
    const shouldPreserveProvidedPath =
      typeof input.storagePath === 'string' &&
      (
        (source === 'whatsapp' && input.storagePath.startsWith('whatsapp/raw/')) ||
        (source === 'rozeegpt' && input.storagePath.startsWith('rozeegpt/'))
      );

    if (!shouldPreserveProvidedPath) {
      finalStoragePath = DocumentClassifier.generateUnmatchedPath(
        source,
        input.inboxMessageId,
        input.fileName
      );
    }
  }
  
  try {
    const db = supabaseAdminClient();

    // Upload file to Supabase Storage (upsert to allow retries)
    // Note: occasionally Supabase storage may respond with non-JSON (HTML) on transient edge/proxy errors.
    // We'll retry a couple of times for these cases.
    const isTransientStorageError = (msg: string) =>
      /Unexpected token\s*'<'.*valid JSON|not valid JSON|fetch failed|network|timeout|ECONNRESET|ETIMEDOUT/i.test(msg);

    let lastUploadError: any = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const upload = await db.storage
        .from(input.storageBucket)
        .upload(finalStoragePath, input.fileBuffer, {
          upsert: true,
          contentType: input.mimeType ?? 'application/octet-stream',
        });

      const uploadError = (upload as any)?.error;
      if (!uploadError) {
        lastUploadError = null;
        break;
      }

      lastUploadError = uploadError;
      const errMsg = uploadError?.message || 'unknown error';
      if (attempt < 3 && isTransientStorageError(errMsg)) {
        logger.warn('Transient storage upload error, retrying', {
          attempt,
          bucket: input.storageBucket,
          path: finalStoragePath,
          error: errMsg,
        });
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt - 1)));
        continue;
      }

      throw new AppError(
        `Failed to upload to storage (bucket=${input.storageBucket}, path=${finalStoragePath}): ${errMsg}`,
        ErrorType.DATABASE,
        500
      );
    }

    if (lastUploadError) {
      const errMsg = lastUploadError?.message || 'unknown error';
      throw new AppError(
        `Failed to upload to storage after retries (bucket=${input.storageBucket}, path=${finalStoragePath}): ${errMsg}`,
        ErrorType.DATABASE,
        500
      );
    }

    // Pre-check for duplicates when DB is accessible
    if (input.attachmentType === 'cv' && sha256) {
      const { data: exists, error: checkErr } = await db
        .from('inbox_attachments')
        .select('id')
        .eq('sha256', sha256)
        .eq('attachment_type', 'cv')
        .limit(1);
      if (!checkErr && Array.isArray(exists) && exists.length > 0) {
        throw new AppError('Duplicate attachment (sha256 + type)', ErrorType.DUPLICATE, 409);
      }
    }
    const { data, error } = await db
      .from('inbox_attachments')
      .insert({
        inbox_message_id: input.inboxMessageId,
        candidate_id: input.candidateId ?? null,
        linked_candidate_id: input.linkedCandidateId ?? null,
        storage_bucket: input.storageBucket,
        storage_path: finalStoragePath,
        file_name: input.fileName,
        mime_type: input.mimeType ?? null,
        sha256,
        whatsapp_wamid: input.whatsappWamid ?? null,
        whatsapp_media_id: input.whatsappMediaId ?? null,
        attachment_type: input.attachmentType ?? 'cv',
        attachment_kind: classification.attachmentKind,
        document_type: classification.documentType,
        received_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) {
      const msg = String(error.message || '');
      const code = (error as any).code || '';
      // Robust duplicate detection for Postgres unique violations
      if (code === '23505' || /duplicate key|unique constraint|already exists/i.test(msg)) {
        if (/inbox_attachments_unique_whatsapp_media/i.test(msg)) {
          throw new AppError('Duplicate WhatsApp media attachment (wamid + media_id)', ErrorType.DUPLICATE, 409);
        }
        throw new AppError('Duplicate attachment (sha256 + type)', ErrorType.DUPLICATE, 409);
      }
      throw error;
    }
    
    logger.info(`Attachment classified and created`, {
      attachmentId: data.id,
      kind: classification.attachmentKind,
      documentType: classification.documentType,
      extractedMetadata: metadata
    });
    
    // Auto-enqueue for document linking if it's a document or unknown type.
    // IMPORTANT: WhatsApp runs identity extraction first, so we do NOT enqueue linking here.
    const source = input.messageSource || 'web';
    const shouldAutoEnqueueLinking = source !== 'whatsapp';
    if (shouldAutoEnqueueLinking && (classification.attachmentKind === 'document' || classification.attachmentKind === 'unknown')) {
      try {
        await enqueueDocumentLink(data.id);
        logger.info(`Enqueued document for linking`, { attachmentId: data.id });
      } catch (enqueueErr) {
        // Log error but don't fail the attachment creation
        logger.error(`Failed to enqueue document link`, { attachmentId: data.id, error: enqueueErr });
      }
    }
    
    return { ...data, extractedMetadata: metadata };
  } catch (err: any) {
    // If we already classified as duplicate, surface it without falling back
    if (err instanceof AppError && err.type === ErrorType.DUPLICATE) {
      throw err;
    }

    // Try robust duplicate detection on raw error blob
    const raw = JSON.stringify(err || {});
    if (/inbox_attachments_unique_whatsapp_media/i.test(raw)) {
      throw new AppError('Duplicate WhatsApp media attachment (wamid + media_id)', ErrorType.DUPLICATE, 409);
    }
    if (/23505|duplicate key|unique constraint|uq_inboxattachments_sha256_type/i.test(raw)) {
      throw new AppError('Duplicate attachment (sha256 + type)', ErrorType.DUPLICATE, 409);
    }

    // Heuristic: only fallback to memory if the inboxMessageId looks like a memory ID
    if (input.inboxMessageId.startsWith('msg_')) {
      logger.warn('Falling back to memory createAttachment due to DB error (memory messageId detected)');
      return memCreateAttachment({
      inboxMessageId: input.inboxMessageId,
      fileName: input.fileName,
      mimeType: input.mimeType,
      attachmentType: input.attachmentType,
      storageBucket: input.storageBucket,
      storagePath: input.storagePath,
      sha256,
      candidateId: input.candidateId,
      linkedCandidateId: input.linkedCandidateId,
      });
    }

    // Otherwise treat as DB error to avoid incorrect 404 from memory fallback
    const detail = err?.message || JSON.stringify(err || {});
    throw new AppError(`Failed to create attachment (database error): ${detail}`, ErrorType.DATABASE, 500);
  }
}

export async function listAttachmentsForMessage(messageId: string) {
  try {
    const db = supabaseAdminClient();
    const { data, error } = await db
      .from('inbox_attachments')
      .select('*')
      .eq('inbox_message_id', messageId)
      .order('created_at', { ascending: false });

    if (error) {
      throw error;
    }
    return data;
  } catch (err) {
    logger.warn('Falling back to memory listAttachmentsForMessage due to DB error');
    return memListAttachmentsForMessage(messageId);
  }
}

export async function deleteAttachment(id: string) {
  try {
    const db = supabaseAdminClient();
    
    // First, get the attachment to find the linked candidate
    const { data: attachment } = await db
      .from('inbox_attachments')
      .select('candidate_id')
      .eq('id', id)
      .single();
    
    const candidateId = attachment?.candidate_id;
    
    // Clean up orphaned parsing_jobs (no foreign key, manual cleanup needed)
    // parsing_jobs schema varies across deployments (inbox_attachment_id vs attachment_id)
    const attempt1 = await db.from('parsing_jobs').delete().eq('inbox_attachment_id', id);
    if ((attempt1 as any)?.error) {
      const attempt2 = await db.from('parsing_jobs').delete().eq('attachment_id', id);
      if ((attempt2 as any)?.error) {
        logger.warn('Failed to delete parsing jobs for attachment (non-fatal)', {
          attachmentId: id,
          error: (attempt2 as any)?.error?.message || (attempt2 as any)?.error,
        });
      }
    }
    logger.info(`Deleted parsing jobs for attachment ${id}`);
    
    // Delete the attachment (this will CASCADE to unmatched_documents if exists)
    const { data, error } = await db
      .from('inbox_attachments')
      .delete()
      .eq('id', id)
      .select()
      .single();

    if (error) {
      if (error.code === 'PGRST116' || error.details?.includes('Results contain 0 rows')) {
        throw new NotFoundError('Inbox attachment');
      }
      throw error;
    }
    
    // If attachment had a linked candidate, delete the candidate and all related data
    if (candidateId) {
      try {
        // Delete candidate (CASCADE will delete: candidate_documents, timeline_events, job_order_candidates, etc.)
        await db
          .from('candidates')
          .delete()
          .eq('id', candidateId);
        logger.info(`Deleted candidate ${candidateId} and all related records along with attachment ${id}`);
      } catch (candidateDeleteError) {
        logger.warn(`Failed to delete candidate ${candidateId}:`, candidateDeleteError);
        // Don't throw - attachment is already deleted
      }
    }
    
    return data;
  } catch (err) {
    logger.warn('Falling back to memory deleteAttachment due to DB error');
    return memDeleteAttachment(id);
  }
}

export async function getAttachmentById(id: string) {
  try {
    const db = supabaseAdminClient();
    const { data, error } = await db
      .from('inbox_attachments')
      .select('*')
      .eq('id', id)
      .single();

    if (error) {
      if ((error as any).code === 'PGRST116') {
        throw new NotFoundError('Inbox attachment');
      }
      throw error;
    }
    return data;
  } catch (err) {
    throw err;
  }
}

export async function getAttachmentSignedUrl(id: string, expiresInSeconds: number = 300) {
  const db = supabaseAdminClient();
  const att = await getAttachmentById(id);
  if (!att?.storage_bucket || !att?.storage_path) {
    throw new AppError('Attachment storage location missing', ErrorType.VALIDATION, 400);
  }
  const { data, error } = await db.storage
    .from(att.storage_bucket)
    .createSignedUrl(att.storage_path, expiresInSeconds);
  if (error) {
    throw new AppError(`Failed to create signed URL: ${error.message}`, ErrorType.DATABASE, 500);
  }
  return data.signedUrl as string;
}

export async function enqueueCvParsingJobForAttachment(
  attachmentId: string,
  /** quiet: read the CV without sending the candidate or partner any message (old CVs read again). */
  options?: { force?: boolean; expiresInSeconds?: number; quiet?: boolean }
) {
  const parsingJobs = new ParsingJobsService();
  let jobRowId: string | null = null;

  try {
    const attachment = await getAttachmentById(attachmentId);
    // The job turns a Word file into a PDF and checks by its content that it is a CV.
    const isWord = isWordFile(attachment?.file_name, attachment?.mime_type);

    if (!options?.force && attachment?.attachment_kind !== 'cv' && !isWord) {
      logger.info('Skipping CV parsing enqueue for non-CV attachment', {
        attachmentId,
        attachmentKind: attachment?.attachment_kind,
        attachmentType: attachment?.attachment_type,
      });
      return { jobId: null, status: 'skipped_non_cv' as const };
    }

    if (!isWord && !isPdfAttachmentForCvParsing({ mimeType: attachment?.mime_type, fileName: attachment?.file_name })) {
      logger.warn('Skipping CV parsing enqueue for non-PDF attachment', {
        attachmentId,
        fileName: attachment?.file_name,
        mimeType: attachment?.mime_type,
        attachmentKind: attachment?.attachment_kind,
        attachmentType: attachment?.attachment_type,
      });
      return { jobId: null, status: 'skipped_non_pdf' as const };
    }

    // Skip re-parsing if already successfully extracted (prevents duplicate OpenAI calls)
    if (!options?.force && attachment?.parsing_status === 'extracted') {
      logger.info('Skipping CV parsing enqueue — attachment already extracted', { attachmentId });
      return { jobId: null, status: 'skipped_already_extracted' as const };
    }

    const fileHash = attachment?.sha256 ?? null;

    const createdJobRow = await parsingJobs.createJob({ attachmentId, fileHash });
    jobRowId = createdJobRow.id;

    await cvParsingQueue.add(
      'parse',
      {
        jobId: createdJobRow.id,
        attachmentId,
        fileHash,
        force: options?.force ?? false,
        quiet: options?.quiet ?? false,
      },
      {
        // 5 attempts × exponential backoff starting at 10s → 10/20/40/80/160s ≈ 5 minutes total.
        // Survives transient Redis rate-limit windows that would burn through
        // the prior 3-attempt × 2s/4s/8s budget in under 15 seconds.
        attempts: 5,
        backoff: { type: 'exponential', delay: 10000 },
        // Keep failed jobs for 24h so they're recoverable via the Retry button
        // long after they stop being interesting for queue-size purposes.
        removeOnComplete: 200,
        removeOnFail: { count: 200, age: 86400 },
      }
    );

    logger.info('Enqueued CV parsing job', { attachmentId, jobId: createdJobRow.id });

    return { jobId: createdJobRow.id, status: 'queued' as const };
  } catch (err) {
    if (jobRowId) {
      try {
        await parsingJobs.setStatus(jobRowId, 'failed', {
          result_json: {
            error: 'QUEUE_ENQUEUE_FAILED',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      } catch {
        // Best-effort only; original error still thrown.
      }
    }
    throw err;
  }
}
