import type { AiImage, AiImageMediaType } from './ai/ai.types';
import { MAX_FILE_BYTES } from './chat-files.service';

export const MAX_PHOTO_BYTES = 4_500_000;

export interface Download {
  data: Buffer;
  mimeType: string;
  fileName: string | null;
}

/** A file from Meta's servers, or null when it can't be fetched or is too big. */
export async function downloadFile(url: string, maxBytes = MAX_FILE_BYTES): Promise<Download | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok || Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > maxBytes) return null;
  const named = /filename="?([^";]+)"?/i.exec(res.headers.get('content-disposition') ?? '')?.[1];
  let fileName: string | null = named?.trim() || null;
  if (!fileName) {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    fileName = /\.\w{2,5}$/.test(last) ? last : null;
  }
  return { data, mimeType: (res.headers.get('content-type') ?? '').split(';')[0].trim() || 'application/octet-stream', fileName };
}

/** A photo for the AI, or null when it can't be fetched or is too big. */
export async function downloadImage(url: string): Promise<AiImage | null> {
  const file = await downloadFile(url, MAX_PHOTO_BYTES);
  if (!file) return null;
  const mediaType = (['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(file.mimeType) ? file.mimeType : 'image/jpeg') as AiImageMediaType;
  return { mediaType, data: file.data.toString('base64') };
}
