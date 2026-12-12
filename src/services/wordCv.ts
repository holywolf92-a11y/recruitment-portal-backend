/**
 * Word CVs (.docx, .doc, RTF). The CV reader only works on PDFs, so the CV job turns a Word file
 * into a PDF first (the parser's /word-to-pdf, LibreOffice) and everything after that sees a PDF.
 * The original file stays in storage next to the PDF: "<path>" and "<path>.pdf".
 */

import crypto from 'crypto';
import { createLogger } from '../utils/errorHandling';
import { fetchParser } from '../utils/parserService';

const logger = createLogger('WordCv');

const WORD_EXTENSION = /\.(docx?|rtf)$/i;
const WORD_MIME = /^(application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/rtf|text\/rtf)\b/i;

/** The file itself can't be opened (damaged, password-protected, not Word): trying again won't help. */
export class UnreadableWordFileError extends Error {}

export function isWordFile(fileName?: string | null, mimeType?: string | null): boolean {
  const name = String(fileName || '').trim();
  // The name wins: phones sometimes send a PDF with a Word type.
  if (/\.pdf$/i.test(name)) return false;
  return WORD_EXTENSION.test(name) || WORD_MIME.test(String(mimeType || '').trim());
}

export function pdfNameOf(fileName: string): string {
  return `${fileName.trim().replace(WORD_EXTENSION, '')}.pdf`;
}

export async function convertWordToPdf(content: Buffer, fileName: string): Promise<Buffer> {
  // A PDF that somebody renamed to .doc
  if (content.subarray(0, 5).toString('latin1') === '%PDF-') return content;

  const body = JSON.stringify({ file_content: content.toString('base64'), file_name: fileName });
  const signature = crypto
    .createHmac('sha256', process.env.PYTHON_HMAC_SECRET || 'dev-hmac-secret')
    .update(body)
    .digest('hex');

  const res = await fetchParser('/word-to-pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-HMAC-Signature': signature },
    body,
  });
  if (res.status === 422) {
    const detail = ((await res.json().catch(() => null)) as { detail?: unknown } | null)?.detail;
    throw new UnreadableWordFileError(typeof detail === 'string' ? detail : 'The Word file could not be opened');
  }
  if (!res.ok) throw new Error(`Word to PDF failed: parser HTTP ${res.status}`);

  const pdf = Buffer.from(String(((await res.json()) as { file_content?: string }).file_content || ''), 'base64');
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('Word to PDF failed: no PDF came back');
  logger.info('Word file turned into a PDF', { fileName, wordBytes: content.length, pdfBytes: pdf.length });
  return pdf;
}
