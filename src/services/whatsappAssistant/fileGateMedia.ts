/** Downloads the files of one turn from WhatsApp so the file gate can look inside them. */
import { createLogger } from '../../utils/errorHandling';
import { downloadMedia, fetchMediaMetadata } from '../whatsappService';
import type { StoredMessage } from './assistantEngine';
import { inspectFile, type GateFile } from './fileGate';
import { fileKindOf } from './messages';

const logger = createLogger('WaFileGate');
const DOWNLOAD_TIMEOUT_MS = 15_000;

async function contentOf(mediaId: string | null | undefined): Promise<Buffer | null> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken || !mediaId) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), DOWNLOAD_TIMEOUT_MS);
    });
    const load = (async () => {
      const meta = (await fetchMediaMetadata(mediaId, accessToken)) as { url?: string };
      return meta?.url ? downloadMedia(meta.url, accessToken) : null;
    })();
    return await Promise.race([load, late]);
  } catch (err) {
    logger.warn('Could not look inside the file; going by its name', { mediaId, err: err instanceof Error ? err.message : String(err) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function gateFilesOf(messages: StoredMessage[]): Promise<GateFile[]> {
  const files = messages.flatMap((m) => {
    const kind = m.direction === 'inbound' ? fileKindOf(m) : null;
    return kind ? [{ kind, mediaId: m.media_id }] : [];
  });
  const readable = files.filter((f) => f.kind === 'pdf' || f.kind === 'word');
  // One file: its pages matter. Several at once get the same answer whatever is inside.
  const content = readable.length === 1 ? await contentOf(readable[0].mediaId) : null;
  return files.map((f) => inspectFile(f.kind, content));
}
