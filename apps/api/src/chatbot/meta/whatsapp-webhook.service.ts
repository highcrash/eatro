import { Injectable, Logger } from '@nestjs/common';

import { normalizePhone } from '../../customer/customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { WhatsAppService } from '../../whatsapp/whatsapp.service';
import { FileKind, IncomingFile, MAX_FILE_BYTES } from '../chat-files.service';
import { ChatbotService } from '../chatbot.service';

interface WaMedia { id?: string; caption?: string; mime_type?: string; filename?: string }
interface WaMessage {
  from?: string;
  id?: string;
  type?: string;
  text?: { body?: string };
  image?: WaMedia;
  audio?: WaMedia;
  video?: WaMedia;
  document?: WaMedia;
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  context?: { referred_product?: unknown };
}
export interface WhatsAppWebhookBody {
  object?: string;
  entry?: {
    id?: string;
    changes?: {
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: WaMessage[];
        statuses?: unknown[];
      };
    }[];
  }[];
}

const UNSUPPORTED = ['location', 'contacts', 'document', 'video', 'order', 'unsupported'];

/** WhatsApp Cloud API events: customer messages become chats; delivery statuses are ignored. */
@Injectable()
export class WhatsAppWebhookService {
  private readonly logger = new Logger(WhatsAppWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsApp: WhatsAppService,
    private readonly chatbot: ChatbotService,
  ) {}

  async process(body: WhatsAppWebhookBody): Promise<void> {
    if (body.object !== 'whatsapp_business_account') return;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'messages') continue;
        const v = change.value ?? {};
        const phoneNumberId = v.metadata?.phone_number_id;
        if (!phoneNumberId || !v.messages?.length) continue;
        const bs = await this.prisma.branchSetting.findFirst({ where: { whatsappPhoneNumberId: phoneNumberId }, select: { branchId: true, whatsappAccessToken: true } });
        if (!bs) {
          this.logger.warn(`WhatsApp event for unknown number ${phoneNumberId}`);
          continue;
        }
        await this.prisma.metaAppSetting.updateMany({ where: { branchId: bs.branchId }, data: { lastWebhookAt: new Date() } });
        for (const m of v.messages) {
          const name = v.contacts?.find((c) => c.wa_id === m.from)?.profile?.name ?? null;
          await this.onMessage(bs.branchId, bs.whatsappAccessToken, m, name).catch((err: Error) => this.logger.warn(`WhatsApp message failed: ${err.message}`));
        }
      }
    }
  }

  private async onMessage(branchId: string, token: string | null, m: WaMessage, name: string | null) {
    if (!m.from || !m.id) return;
    if (m.type === 'reaction' || m.type === 'sticker' || m.type === 'system') return;

    let text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '';
    const files: IncomingFile[] = [];
    // A photo sent as a document is still a photo.
    const hasPhoto = m.type === 'image' || (m.type === 'document' && !!m.document?.mime_type?.startsWith('image/'));
    const media = m.type === 'image' ? m.image : m.type === 'audio' ? m.audio : m.type === 'video' ? m.video : m.type === 'document' ? m.document : undefined;
    if (media) {
      text = media.caption ?? '';
      const kind: FileKind = hasPhoto ? 'IMAGE' : m.type === 'audio' ? 'AUDIO' : m.type === 'video' ? 'VIDEO' : 'FILE';
      if (media.id && token) {
        const file = await this.whatsApp.downloadMedia({ mediaId: media.id, accessToken: token.trim(), maxBytes: MAX_FILE_BYTES }).catch((err: Error) => {
          this.logger.warn(`WhatsApp file not downloaded: ${err.message}`);
          return null;
        });
        if (file) files.push({ kind, mimeType: file.mimeType.split(';')[0].trim(), data: file.data, fileName: media.filename ?? null });
      }
    }

    await this.chatbot.handleIncoming({
      branchId,
      channel: 'WHATSAPP',
      externalUserId: m.from,
      text,
      files,
      hasPhoto,
      voice: m.type === 'audio',
      unsupported: !hasPhoto && UNSUPPORTED.includes(m.type ?? ''),
      externalId: m.id,
      customerName: name,
      knownPhone: normalizePhone(m.from),
    });
  }
}
