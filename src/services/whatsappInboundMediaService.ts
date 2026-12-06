/**
 * Customer → inbox media: keeps a copy of photos, voice notes, videos, stickers and
 * non-PDF documents so staff can see them in the WhatsApp inbox.
 *
 * Why: the CV pipeline (whatsappMediaWorker) only downloads PDFs, and Meta deletes a
 * customer's file after about 7 days, so anything else was never viewable. The copy is
 * saved when the message arrives (worker) and, as a fallback, the first time staff open it
 * (media-url route). Voice notes are converted to .m4a so every browser can play them.
 *
 * The copy's location is kept in whatsapp_messages.raw.storage_bucket / storage_path,
 * the same fields media sent from the inbox uses.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { supabaseAdminClient } from '../config/database';
import { createLogger } from '../utils/errorHandling';
import { baseMime, convertToPlayableAudio, safeFileName } from './whatsappMediaService';

const logger = createLogger('WhatsAppInboundMedia');
const GRAPH_BASE = 'https://graph.facebook.com/v20.0';
const MAX_BYTES = 32 * 1024 * 1024;
const BUCKET = 'documents';

// Never keep or serve programs or shortcuts.
const BLOCKED_EXTENSIONS = new Set(['lnk', 'exe', 'dll', 'bat', 'cmd', 'msi', 'scr', 'com', 'vbs', 'js', 'jar', 'ps1', 'apk']);

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt',
};
// Formats every browser already plays; anything else that is audio gets converted.
const PLAYABLE_AUDIO = new Set(['audio/mp4', 'audio/mpeg', 'audio/aac']);

export type InboundMediaMessage = {
  id: string;
  media_id: string | null;
  mime_type?: string | null;
  file_name?: string | null;
  message_type?: string | null;
  raw?: any;
};

export type InboundMediaCopy =
  | { saved: true; bucket: string; path: string }
  | { saved: false; expired: boolean };

function extensionOf(fileName: string | null | undefined): string {
  const match = /\.([a-z0-9]{1,5})$/i.exec(fileName || '');
  return match ? match[1].toLowerCase() : '';
}

/** True when this file is a program/shortcut we must not store or hand out. */
export function isBlockedMediaFile(fileName: string | null | undefined): boolean {
  return BLOCKED_EXTENSIONS.has(extensionOf(fileName));
}

async function setRawFields(message: InboundMediaMessage, fields: Record<string, unknown>) {
  const raw = message.raw && typeof message.raw === 'object' && !Array.isArray(message.raw) ? message.raw : {};
  const { error } = await supabaseAdminClient()
    .from('whatsapp_messages')
    .update({ raw: { ...raw, ...fields } })
    .eq('id', message.id);
  if (error) throw error;
}

async function convertAudio(buffer: Buffer): Promise<Buffer | null> {
  const inputPath = path.join(os.tmpdir(), `wa-in-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  let outputPath: string | null = null;
  try {
    await fs.promises.writeFile(inputPath, buffer);
    outputPath = await convertToPlayableAudio(inputPath);
    return await fs.promises.readFile(outputPath);
  } catch (err) {
    logger.warn('Voice note conversion failed; keeping the original', {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    fs.promises.unlink(inputPath).catch(() => {});
    if (outputPath) fs.promises.unlink(outputPath).catch(() => {});
  }
}

async function downloadAndStore(message: InboundMediaMessage): Promise<InboundMediaCopy> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken || !message.media_id) return { saved: false, expired: false };
  if (isBlockedMediaFile(message.file_name)) return { saved: false, expired: false };

  const metaRes = await fetch(`${GRAPH_BASE}/${message.media_id}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!metaRes.ok) {
    // Meta answers 400/404 once it has deleted the file (after ~7 days). Remember that,
    // so we don't ask again every time the chat is opened.
    if (metaRes.status === 400 || metaRes.status === 404) {
      await setRawFields(message, { media_expired: true }).catch(() => {});
      return { saved: false, expired: true };
    }
    logger.warn('Media lookup failed', { status: metaRes.status, messageId: message.id });
    return { saved: false, expired: false };
  }
  const meta = (await metaRes.json()) as { url?: string; mime_type?: string; file_size?: number };
  if (!meta?.url) return { saved: false, expired: false };
  if (meta.file_size && meta.file_size > MAX_BYTES) {
    logger.warn('Media too large to keep a copy', { messageId: message.id, size: meta.file_size });
    return { saved: false, expired: false };
  }

  const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!fileRes.ok) {
    logger.warn('Media download failed', { status: fileRes.status, messageId: message.id });
    return { saved: false, expired: false };
  }
  let buffer: Buffer = Buffer.from(await fileRes.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_BYTES) return { saved: false, expired: false };

  let mime = baseMime(meta.mime_type || message.mime_type) || 'application/octet-stream';
  if (mime.startsWith('audio/') && !PLAYABLE_AUDIO.has(mime)) {
    const converted = await convertAudio(buffer);
    if (converted) {
      buffer = converted;
      mime = 'audio/mp4';
    }
  }

  const ext = EXT_BY_MIME[mime] || extensionOf(message.file_name) || 'bin';
  const baseName = safeFileName(message.file_name, `${message.message_type || 'media'}`).replace(/\.[a-z0-9]{1,5}$/i, '');
  const storagePath = `whatsapp-inbound/${message.id}/${baseName}.${ext}`;

  const { error } = await supabaseAdminClient()
    .storage.from(BUCKET)
    .upload(storagePath, buffer, { contentType: mime, upsert: true });
  if (error) {
    logger.warn('Could not store media copy', { messageId: message.id, err: error.message });
    return { saved: false, expired: false };
  }

  await setRawFields(message, { storage_bucket: BUCKET, storage_path: storagePath, storage_mime: mime });
  return { saved: true, bucket: BUCKET, path: storagePath };
}

// One download per message at a time, even if several staff open the chat together.
const inFlight = new Map<string, Promise<InboundMediaCopy>>();

/** Downloads the customer's file from WhatsApp and keeps a copy for the inbox. Never throws. */
export function saveInboundMediaCopy(message: InboundMediaMessage): Promise<InboundMediaCopy> {
  const running = inFlight.get(message.id);
  if (running) return running;
  const job = downloadAndStore(message)
    .catch((err) => {
      logger.warn('Keeping a media copy failed', {
        messageId: message.id,
        err: err instanceof Error ? err.message : String(err),
      });
      return { saved: false, expired: false } as InboundMediaCopy;
    })
    .finally(() => inFlight.delete(message.id));
  inFlight.set(message.id, job);
  return job;
}

/** Worker hook: keep a copy of the message with this WhatsApp id, unless one exists already. */
export async function saveInboundMediaCopyByWamid(wamid: string): Promise<InboundMediaCopy | null> {
  const { data } = await supabaseAdminClient()
    .from('whatsapp_messages')
    .select('id,media_id,mime_type,file_name,message_type,raw')
    .eq('meta_message_id', wamid)
    .maybeSingle();
  const message = data as InboundMediaMessage | null;
  if (!message?.media_id || message.raw?.storage_path) return null;
  return saveInboundMediaCopy(message);
}
