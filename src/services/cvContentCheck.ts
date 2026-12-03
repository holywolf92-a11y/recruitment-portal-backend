/**
 * Is this PDF a CV? Decided by its content (the parser's /categorize-document), not its file name.
 *
 * Emailed CVs are often called "Kamran pdf.pdf", "CamScanner 11-21.pdf" or just a person's name.
 * The file-name classifier marks those 'unknown' (or 'document' when the subject mentions a visa
 * or certificate), and an attachment that isn't kind 'cv' is never parsed.
 */

import crypto from 'crypto';
import { createLogger } from '../utils/errorHandling';
import { fetchParser } from '../utils/parserService';

const logger = createLogger('CvContentCheck');

export interface CvContentCheckInput {
  content: Buffer;
  fileName: string;
  mimeType?: string | null;
}

export function isPdfFile(fileName: string, mimeType?: string | null): boolean {
  return String(mimeType || '').toLowerCase().startsWith('application/pdf') || /\.pdf$/i.test(fileName || '');
}

/**
 * true = CV, false = some other document. When the check itself fails the answer is true: the CV
 * parser then records a visible, retryable failure instead of the file being dropped silently.
 */
export async function isCvByContent(input: CvContentCheckInput): Promise<boolean> {
  const body = JSON.stringify({
    file_content: input.content.toString('base64'),
    file_name: input.fileName,
    mime_type: 'application/pdf',
    operation: 'categorize_document',
  });
  const signature = crypto
    .createHmac('sha256', process.env.PYTHON_HMAC_SECRET || 'dev-hmac-secret')
    .update(body)
    .digest('hex');

  try {
    const res = await fetchParser('/categorize-document', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-HMAC-Signature': signature },
      body,
    });
    if (!res.ok) throw new Error(`parser HTTP ${res.status}`);
    const result = (await res.json()) as { success?: boolean; category?: string; error?: string };
    if (!result?.success || !result.category) throw new Error(result?.error || 'no category returned');
    logger.info('Document categorized by content', { fileName: input.fileName, category: result.category });
    return result.category === 'cv_resume';
  } catch (err) {
    logger.warn('Content check failed; treating the file as a CV', {
      fileName: input.fileName,
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}
