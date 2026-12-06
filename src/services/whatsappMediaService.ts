/**
 * Staff → WhatsApp media: photos, videos, voice notes and documents from the inbox.
 *
 * Flow: the uploaded file (on disk, never fully in memory) is checked against WhatsApp's
 * limits, voice notes are converted to OGG/Opus (the only format WhatsApp shows as a voice
 * note; Chrome records WebM, iPhones record MP4), the file is uploaded to the Meta media API,
 * then sent. A copy goes to Supabase storage so the inbox can show it later.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ffmpegPath from 'ffmpeg-static';
import { supabaseAdminClient } from '../config/database';
import { AppError, ErrorType, createLogger } from '../utils/errorHandling';

const logger = createLogger('WhatsAppMedia');
const GRAPH_BASE = 'https://graph.facebook.com/v20.0';
const MB = 1024 * 1024;

export type OutgoingMediaType = 'image' | 'video' | 'audio' | 'document';

/** WhatsApp Cloud API limits (https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media). */
const LIMITS = {
  image: 5 * MB,
  video: 16 * MB,
  audio: 16 * MB,
  document: 100 * MB,
};
export const MAX_UPLOAD_BYTES = LIMITS.document;

// The only file types the Meta media API accepts (checked against the live API, Dec 2026).
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/3gpp']);
const AUDIO_TYPES = new Set(['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/amr', 'audio/ogg', 'audio/opus']);
const DOCUMENT_TYPES_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/plain',
};
const DOCUMENT_TYPES = new Set(Object.values(DOCUMENT_TYPES_BY_EXT));
// Browsers name some types differently from what WhatsApp expects.
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'audio/x-aac': 'audio/aac',
  'video/x-m4v': 'video/mp4',
  'text/csv': 'text/plain',
};

/** Strips parameters ("audio/webm;codecs=opus" → "audio/webm") and lowercases. */
export function baseMime(mime: string | null | undefined): string {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  return MIME_ALIASES[base] ?? base;
}

function extensionOf(fileName: string): string {
  const match = /\.([a-z0-9]{1,5})$/i.exec(fileName || '');
  return match ? match[1].toLowerCase() : '';
}

export type MediaPlan = {
  type: OutgoingMediaType;
  mime: string;
  /** The file must be converted first: to an MP4 video, or to an OGG/Opus audio note. */
  convert?: 'video' | 'voice';
};

export const UNSUPPORTED_FILE_MESSAGE =
  "WhatsApp can't send this type of file. You can send photos (JPG, PNG), videos, voice notes and audio, PDF, Word, Excel, PowerPoint and text files.";

/** Picks how a file goes out, given WhatsApp's accepted types and size limits. */
export function classifyOutgoingMedia(input: { mime: string; size: number; fileName: string }): MediaPlan {
  const mime = baseMime(input.mime);
  const ext = extensionOf(input.fileName);
  if (input.size > LIMITS.document) {
    throw new AppError('File is too large: WhatsApp allows up to 100 MB.', ErrorType.VALIDATION, 413);
  }

  if (IMAGE_TYPES.has(mime)) {
    if (input.size > LIMITS.image) throw new AppError('Photo is too large: WhatsApp allows up to 5 MB.', ErrorType.VALIDATION, 413);
    return { type: 'image', mime };
  }
  if (mime.startsWith('video/')) {
    if (VIDEO_TYPES.has(mime) && input.size <= LIMITS.video) return { type: 'video', mime };
    return { type: 'video', mime: 'video/mp4', convert: 'video' }; // .mov, .webm or over 16 MB
  }
  if (mime.startsWith('audio/')) {
    if (AUDIO_TYPES.has(mime) && input.size <= LIMITS.audio) return { type: 'audio', mime };
    return { type: 'audio', mime: 'audio/ogg', convert: 'voice' }; // .wav, .webm, …
  }
  if (DOCUMENT_TYPES.has(mime)) return { type: 'document', mime };
  // Phones often label Office files "application/octet-stream": go by the extension.
  if (DOCUMENT_TYPES_BY_EXT[ext]) return { type: 'document', mime: DOCUMENT_TYPES_BY_EXT[ext] };
  throw new AppError(UNSUPPORTED_FILE_MESSAGE, ErrorType.VALIDATION, 415);
}

/** Converts a video to H.264/AAC MP4 (at most 720p) so WhatsApp plays it. Returns the new path. */
export async function convertToWhatsAppVideo(inputPath: string): Promise<string> {
  const outputPath = path.join(os.tmpdir(), `wa-video-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`);
  await runFfmpeg(
    ['-i', inputPath, '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', '-threads', '2', outputPath],
    outputPath,
    180_000,
    'Could not prepare the video for WhatsApp. Try a shorter clip.',
  );
  const { size } = await fs.promises.stat(outputPath);
  if (size > LIMITS.video) {
    fs.promises.unlink(outputPath).catch(() => {});
    throw new AppError('Video is too long: WhatsApp allows up to 16 MB. Try a shorter clip.', ErrorType.VALIDATION, 413);
  }
  return outputPath;
}

/** File name safe for storage paths and the WhatsApp document name. */
export function safeFileName(name: string | null | undefined, fallback: string): string {
  const cleaned = String(name || '')
    .normalize('NFKD')
    .replace(/[^\w.\- ()]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-120);
  return cleaned || fallback;
}

/** Runs ffmpeg (a separate process, so it doesn't use the API's memory budget). */
async function runFfmpeg(args: string[], outputPath: string, timeoutMs: number, userMessage: string) {
  if (!ffmpegPath) throw new AppError(userMessage, ErrorType.INTERNAL, 500);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath as string, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 2000) stderr += String(chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  }).catch((err) => {
    fs.promises.unlink(outputPath).catch(() => {});
    logger.error('Media conversion failed', { err: err instanceof Error ? err.message : String(err) });
    throw new AppError(userMessage, ErrorType.INTERNAL, 500);
  });
}

/** Converts any recorded audio to a mono OGG/Opus voice note. Returns the new file's path. */
export async function convertToVoiceNote(inputPath: string): Promise<string> {
  const outputPath = path.join(os.tmpdir(), `wa-voice-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`);
  await runFfmpeg(
    ['-i', inputPath, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', outputPath],
    outputPath,
    60_000,
    'Could not prepare the voice note. Please try recording again.',
  );
  return outputPath;
}

/**
 * Converts a received voice note (OGG/Opus) to AAC in an .m4a file, which every browser
 * plays, iPhone Safari included. Returns the new file's path.
 */
export async function convertToPlayableAudio(inputPath: string): Promise<string> {
  const outputPath = path.join(os.tmpdir(), `wa-play-${Date.now()}-${Math.random().toString(36).slice(2)}.m4a`);
  await runFfmpeg(
    ['-i', inputPath, '-vn', '-ac', '1', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', outputPath],
    outputPath,
    60_000,
    'Could not convert the voice message.',
  );
  return outputPath;
}

/** Reads Meta's error message ("(#131053) Media upload error…") for staff-facing errors. */
async function metaError(res: Response, fallback: string): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.error_user_msg || parsed?.error?.message;
    if (msg) return `${fallback}: ${msg}`;
  } catch { /* not JSON */ }
  return fallback;
}

/** Uploads a file on disk to the Meta media API and returns its media id. */
export async function uploadMediaToWhatsApp(params: {
  phoneNumberId: string;
  accessToken: string;
  filePath: string;
  mime: string;
  fileName: string;
}): Promise<string> {
  const blob = await fs.openAsBlob(params.filePath, { type: params.mime });
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', params.mime);
  form.append('file', blob, params.fileName);

  const res = await fetch(`${GRAPH_BASE}/${params.phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${params.accessToken}` },
    body: form,
  });
  if (!res.ok) {
    const message = await metaError(res, 'WhatsApp did not accept the file');
    logger.error('Media upload failed', { status: res.status, message });
    throw new AppError(message, ErrorType.EXTERNAL_SERVICE, 502);
  }
  const data = (await res.json()) as { id?: string };
  if (!data?.id) throw new AppError('WhatsApp did not return a media id', ErrorType.EXTERNAL_SERVICE, 502);
  return data.id;
}

/** Sends an already-uploaded media item. Captions work on images, videos and documents. */
export async function sendMediaMessage(params: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  type: OutgoingMediaType;
  mediaId: string;
  caption?: string;
  fileName?: string;
}) {
  const media: Record<string, string> = { id: params.mediaId };
  if (params.caption && params.type !== 'audio') media.caption = params.caption.slice(0, 1024);
  if (params.type === 'document' && params.fileName) media.filename = params.fileName;

  const res = await fetch(`${GRAPH_BASE}/${params.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${params.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: params.to, type: params.type, [params.type]: media }),
  });
  if (!res.ok) {
    const message = await metaError(res, 'Failed to send on WhatsApp');
    logger.error('Media send failed', { status: res.status, message });
    throw new AppError(message, ErrorType.EXTERNAL_SERVICE, 502);
  }
  return res.json() as Promise<any>;
}

/** Keeps a copy so the inbox can show what was sent (best effort: sending doesn't depend on it). */
export async function storeOutboundMediaCopy(params: {
  conversationId: string;
  filePath: string;
  mime: string;
  fileName: string;
}): Promise<{ bucket: string; path: string } | null> {
  const bucket = 'documents';
  const storagePath = `whatsapp-outbound/${params.conversationId}/${Date.now()}-${params.fileName}`;
  try {
    const blob = await fs.openAsBlob(params.filePath, { type: params.mime });
    const { error } = await supabaseAdminClient()
      .storage.from(bucket)
      .upload(storagePath, blob, { contentType: params.mime, upsert: false });
    if (error) throw error;
    return { bucket, path: storagePath };
  } catch (err) {
    logger.warn('Could not keep a copy of sent media', { err: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
