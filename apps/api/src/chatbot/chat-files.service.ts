import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharpModule = require('sharp');

import { PrismaService } from '../prisma/prisma.service';
import type { AiImage } from './ai/ai.types';

const sharp = sharpModule;

export type FileKind = 'IMAGE' | 'AUDIO' | 'VIDEO' | 'FILE';

/** A file as it arrived from the customer. */
export interface IncomingFile {
  kind: FileKind;
  mimeType: string;
  data: Buffer;
  fileName?: string | null;
}

/** Bigger files are left where they are; staff open them in the Page inbox or WhatsApp. */
export const MAX_FILE_BYTES = 16_000_000;
/** Files kept per chat per day, so nobody can fill the storage from the website chat. */
const MAX_FILES_PER_DAY = 40;
const PHOTO_SIDE = 1600;

/** Types a browser may show in the page. Anything else is only offered as a download. */
const SAFE_INLINE = /^(image\/(jpeg|png|webp|gif)|audio\/[\w.+-]+|video\/(mp4|webm|quicktime|3gpp)|application\/pdf)$/;

const SPACES_BUCKET = process.env.SPACES_BUCKET ?? '';
const SPACES_KEY = process.env.SPACES_KEY ?? '';
const SPACES_SECRET = process.env.SPACES_SECRET ?? '';
const SPACES_REGION = process.env.SPACES_REGION ?? 'sgp1';
const SPACES_ENDPOINT = process.env.SPACES_ENDPOINT ?? `https://${SPACES_REGION}.digitaloceanspaces.com`;
const useSpaces = Boolean(SPACES_BUCKET && SPACES_KEY && SPACES_SECRET);

/** Outside the public /uploads folder: customer files are never served without a login. */
const LOCAL_DIR = join(process.cwd(), 'apps', 'api', 'private-uploads');

/** Where the bytes live: a private object in Spaces, or a local folder in development. */
@Injectable()
export class ChatFileStore {
  private readonly s3 = useSpaces
    ? new S3Client({ region: SPACES_REGION, endpoint: SPACES_ENDPOINT, forcePathStyle: false, credentials: { accessKeyId: SPACES_KEY, secretAccessKey: SPACES_SECRET } })
    : null;

  async save(path: string, data: Buffer, mimeType: string): Promise<void> {
    if (this.s3) {
      await this.s3.send(new PutObjectCommand({ Bucket: SPACES_BUCKET, Key: path, Body: data, ContentType: mimeType, ACL: 'private' }));
      return;
    }
    const full = join(LOCAL_DIR, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }

  async read(path: string): Promise<Buffer> {
    if (this.s3) {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: SPACES_BUCKET, Key: path }));
      return Buffer.from(await res.Body!.transformToByteArray());
    }
    return readFile(join(LOCAL_DIR, path));
  }

  async remove(path: string): Promise<void> {
    if (this.s3) await this.s3.send(new DeleteObjectCommand({ Bucket: SPACES_BUCKET, Key: path }));
    else await unlink(join(LOCAL_DIR, path)).catch(() => undefined);
  }
}

/**
 * Photos and files customers send in chat: kept for staff to see, private,
 * and deleted together with the chat.
 */
@Injectable()
export class ChatFilesService {
  private readonly logger = new Logger(ChatFilesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: ChatFileStore,
  ) {}

  /** Photos are turned upright and made small enough for the AI; a photo that can't be opened is kept as a plain file. */
  async prepare(files: IncomingFile[] | undefined): Promise<IncomingFile[]> {
    return Promise.all(
      (files ?? []).slice(0, 10).map(async (f) => {
        if (f.kind !== 'IMAGE') return f;
        try {
          const data = await sharp(f.data, { failOn: 'none', limitInputPixels: 60_000_000 })
            .rotate()
            .resize({ width: PHOTO_SIDE, height: PHOTO_SIDE, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 82 })
            .toBuffer();
          return { ...f, data, mimeType: 'image/jpeg' };
        } catch (err) {
          this.logger.warn(`Photo could not be opened: ${(err as Error).message}`);
          return { ...f, kind: 'FILE' as const };
        }
      }),
    );
  }

  /** Never throws: a storage problem must not stop the reply to the customer. */
  async save(branchId: string, conversationId: string, messageId: string, files: IncomingFile[]): Promise<void> {
    if (files.length === 0) return;
    try {
      const today = await this.prisma.chatAttachment.count({ where: { message: { conversationId }, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } });
      for (const f of files.slice(0, Math.max(0, MAX_FILES_PER_DAY - today))) {
        const storagePath = `chat-private/${branchId}/${randomUUID()}`;
        await this.store.save(storagePath, f.data, f.mimeType);
        await this.prisma.chatAttachment.create({
          data: { messageId, kind: f.kind, mimeType: f.mimeType.slice(0, 100), fileName: f.fileName?.slice(0, 200) || null, size: f.data.length, storagePath },
        });
      }
    } catch (err) {
      this.logger.error(`Customer file not saved: ${(err as Error).message}`);
    }
  }

  async open(branchId: string, id: string): Promise<{ data: Buffer; mimeType: string; fileName: string; inline: boolean }> {
    const a = await this.prisma.chatAttachment.findFirst({ where: { id, message: { conversation: { branchId } } } });
    if (!a) throw new NotFoundException('File not found');
    const data = await this.store.read(a.storagePath).catch((err: Error) => {
      this.logger.warn(`Customer file ${id} not readable: ${err.message}`);
      throw new NotFoundException('This file could not be opened');
    });
    const inline = SAFE_INLINE.test(a.mimeType);
    return { data, mimeType: inline ? a.mimeType : 'application/octet-stream', fileName: a.fileName ?? `${a.kind.toLowerCase()}-${a.id}`, inline };
  }

  /** Deletes the stored files of chats about to be deleted. */
  async removeForConversations(where: { branchId: string; lastMessageAt: { lt: Date } }): Promise<void> {
    const rows = await this.prisma.chatAttachment.findMany({ where: { message: { conversation: where } }, select: { id: true, storagePath: true } });
    for (const r of rows) await this.store.remove(r.storagePath).catch((err: Error) => this.logger.warn(`Customer file ${r.id} not deleted: ${err.message}`));
  }
}

export const toAiImage = (f: IncomingFile): AiImage => ({ mediaType: 'image/jpeg', data: f.data.toString('base64') });

/** What a message without words is shown as in the inbox. */
export function fileLabel(files: IncomingFile[]): string {
  const f = files.find((x) => x.kind !== 'IMAGE');
  if (!f) return '';
  if (f.kind === 'AUDIO') return '[voice message]';
  if (f.kind === 'VIDEO') return '[video]';
  return `[file${f.fileName ? `: ${f.fileName.replace(/[[\]\n]/g, ' ').slice(0, 80)}` : ''}]`;
}
