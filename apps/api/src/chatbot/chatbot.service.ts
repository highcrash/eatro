import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ChatChannel, ChatConversation, ChatbotSetting } from '@prisma/client';

import { CustomerService } from '../customer/customer.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReservationService } from '../reservation/reservation.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { RestoraPosGateway } from '../ws-gateway/restora-pos.gateway';
import { AiRouterService, AiRunResult } from './ai/ai-router.service';
import type { AiImage, AiMessage, AiRequest } from './ai/ai.types';
import { ChatFilesService, fileLabel, IncomingFile, toAiImage } from './chat-files.service';
import { CHAT_COMPLAINT_LINE, classifyComment, complaintLevel, topicOf } from './classify';
import { ComplaintService } from './complaint.service';
import { MenuCard, MenuContextService, MenuSnapshot, toCard } from './menu-context';
import { MetaAccountService } from './meta/meta-account.service';
import { MetaClient, MetaError } from './meta/meta.client';
import { OfferService } from './offer.service';
import { offerLine } from './offers';
import { parsePhotoReading, photoNote } from './photo-reading';
import { PostContextService, PostRef } from './post-context.service';
import { PushService } from './push/push.service';
import { formatPartyQuote, priceParty } from './party-planner';
import { buildSystemPrompt, buildVisionPrompt, contextLine } from './prompt';
import { AiReply, checkReply, detectLang, ownerAmounts, parseAiReply } from './reply';
import { inOpeningHours, normalizeTime, timeOnlyMessage } from './booking-time';
import { bookingDay, bookingWhen, extractPhone, fillPlaceholders, greetingOnly, matchQuickReply, phrase, ReplyLang, slotClock } from './text';
import { ChatVerificationService, CheckResult, codeIn, MAX_TRIES, Verified } from './verification.service';

export interface IncomingMessage {
  branchId: string;
  channel: ChatChannel;
  externalUserId: string;
  text: string;
  /** Photos, voice notes and files, as downloaded from the channel. */
  files?: IncomingFile[];
  /** A photo arrived, even if it could not be downloaded. */
  hasPhoto?: boolean;
  /** The customer shared a Facebook/Instagram post into the chat. */
  sharedPost?: PostRef | null;
  voice?: boolean;
  /** Location, contact card, file or video: passed to staff with a short holding reply. */
  unsupported?: boolean;
  /** WhatsApp: the sender's own number, already known. */
  knownPhone?: string | null;
  /** The channel's own message id, for de-duplicating webhook retries. */
  externalId?: string | null;
  customerName?: string | null;
  /** Admin "Test bot": always answers, saves no bookings or enquiries. */
  isTest?: boolean;
}

export interface BotOutput {
  text: string;
  cards: MenuCard[];
  source: 'QUICK_REPLY' | 'AI' | 'FALLBACK' | 'SYSTEM';
  /** The language the AI answered in, when it did. */
  lang?: ReplyLang;
  /** The reply already dealt with the customer's number (a booking asked for the code). */
  phoneHandled?: boolean;
}

/**
 * A table request waiting for the customer: for their code, or (with
 * `offered`) for them to pick one of the free times the system offered.
 */
interface PendingBooking {
  date: string;
  time: string;
  guests: number;
  name: string;
  occasion: string | null;
  savedAt: string;
  offered?: string[];
}

interface BookResult {
  text: string;
  reservationId?: string;
  ready?: boolean;
  /** The time that was checked, as 24-hour HH:mm. */
  time?: string;
  /** Free times offered instead of the one asked for. */
  offered?: string[];
  /** The line says the time is not available: show it instead of the AI's own words. */
  replace?: boolean;
}

type BookingRequest = { date: string; time: string; guests: number; name: string; occasion: string | null };

/** A held booking is dropped after a day: the customer has moved on. */
const PENDING_BOOKING_MS = 24 * 3600_000;

export interface HandleResult {
  conversationId: string;
  reply: BotOutput | null;
  /**
   * REPLIED: sent now. DRAFTED: waiting for staff. HUMAN: staff are handling the chat. OFF: channel switched off.
   * CAPPED: WhatsApp monthly limit reached. MERGED: a newer message from the same customer is answered together with this one.
   */
  status: 'REPLIED' | 'DRAFTED' | 'HUMAN' | 'OFF' | 'DUPLICATE' | 'CAPPED' | 'MERGED';
}

/** The photos in the messages being answered. */
interface BurstPhotos {
  /** Messages with a photo, including any that could not be downloaded. */
  ids: string[];
  images: AiImage[];
}

/** Photos sent close together that the AI looks at in one go. */
const MAX_PHOTOS_READ = 4;
/** Photos wait in memory only until their message is answered. */
const PHOTO_WAIT_MS = 10 * 60_000;
const HISTORY_LIMIT = 12;
/** At most this many messages from one burst are answered together. */
const BURST_MAX = 6;
/** Rows that stand in for a photo, voice note or shared post; not something to answer as text. */
const PLACEHOLDER = /^\[(photo|voice message|video|location or contact|verification code|(file|shared a post)[^\]]*)\]$/;
/** What a verification code is stored as, so the code itself never reaches the AI or the inbox. */
const CODE_PLACEHOLDER = '[verification code]';
/** The bot offers the welcome coupon at most this often per chat. */
const MAX_INVITES = 2;
const INVITE_GAP_MS = 12 * 3600_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const DEFAULT_QUICK_REPLIES: { title: string; keywords: string[]; answer: string }[] = [
  {
    title: 'Opening hours',
    keywords: ['opening hours', 'open time', 'when do you open', 'when are you open', 'what time do you open', 'are you open', 'open now', 'closing time', 'kokhon khole', 'kokhon khola', 'kokhon bondho', 'khola ache', 'koyta e khole', 'কখন খোলে', 'কখন খোলা', 'খোলা আছে', 'কয়টায় খোলে', 'কখন বন্ধ'],
    answer: "We're open {openingHours}. See you soon!\nআমরা খোলা থাকি {openingHours}।",
  },
  {
    title: 'Location',
    keywords: ['location', 'address', 'where are you', 'where is it', 'direction', 'directions', 'map', 'kothay', 'kotha', 'thikana', 'location ta', 'কোথায়', 'ঠিকানা', 'লোকেশন'],
    answer: 'We are at {address}. Map and directions: {siteUrl}/contact\nআমাদের ঠিকানা: {address}',
  },
  {
    title: 'Phone number',
    keywords: ['phone number', 'contact number', 'call you', 'your number', 'number dao', 'number den', 'নম্বর', 'ফোন নম্বর'],
    answer: 'You can call us on {phone}.\nআমাদের নম্বর: {phone}',
  },
  {
    title: 'Menu',
    keywords: ['menu', 'full menu', 'see the menu', 'menu dekhte chai', 'menu ta', 'মেনু'],
    answer: 'Here is our full menu with photos and prices: {siteUrl}/menu\nIs there a dish you would like to know about?',
  },
  {
    title: 'Book online',
    keywords: ['booking link', 'book online', 'reservation link', 'reservation page'],
    answer: 'You can book a table here: {siteUrl}/reservation, or tell me the date, time and number of guests and I will send the request.',
  },
];

@Injectable()
export class ChatbotService {
  private readonly logger = new Logger(ChatbotService.name);
  /**
   * Social chats: how long to wait for more messages before answering, since
   * people often type in bursts ("vai" / "jhal khabar ache?" / "dam koto?").
   */
  burstWaitMs = Number(process.env.CHAT_BURST_WAIT_MS ?? 4000);
  /** One reply at a time per chat, so each reply sees the one before it. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** Photos waiting to be answered, by message id. */
  private readonly photos = new Map<string, { images: AiImage[]; at: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: AiRouterService,
    private readonly menus: MenuContextService,
    private readonly reservations: ReservationService,
    private readonly customers: CustomerService,
    private readonly ws: RestoraPosGateway,
    private readonly complaints: ComplaintService,
    private readonly meta: MetaClient,
    private readonly metaAccounts: MetaAccountService,
    private readonly posts: PostContextService,
    private readonly whatsApp: WhatsAppService,
    private readonly push: PushService,
    private readonly verify: ChatVerificationService,
    private readonly files: ChatFilesService,
    private readonly offers: OfferService,
  ) {}

  /** Live values for {placeholders} in pre-ready answers. */
  async placeholderValues(branchId: string) {
    const facts = await this.branchFacts(branchId);
    const siteUrl = this.menus.siteUrl();
    return { openingHours: facts.openingHours, address: facts.address, phone: facts.phone, siteUrl, menuUrl: `${siteUrl}/menu`, reservationUrl: `${siteUrl}/reservation` };
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  /** The branch's settings, created with starter quick replies on first use. */
  async getSettings(branchId: string): Promise<ChatbotSetting> {
    const existing = await this.prisma.chatbotSetting.findUnique({ where: { branchId } });
    if (existing) return existing;
    const created = await this.prisma.chatbotSetting.upsert({ where: { branchId }, create: { branchId }, update: {} });
    if ((await this.prisma.chatQuickReply.count({ where: { branchId } })) === 0) {
      await this.prisma.chatQuickReply.createMany({
        data: DEFAULT_QUICK_REPLIES.map((q, i) => ({ branchId, title: q.title, keywords: q.keywords.join('\n'), answer: q.answer, priority: 10 - i })),
      });
    }
    return created;
  }

  modeFor(settings: ChatbotSetting, channel: ChatChannel) {
    return { WEB: settings.webMode, MESSENGER: settings.messengerMode, INSTAGRAM: settings.instagramMode, WHATSAPP: settings.whatsappMode }[channel];
  }

  private async branchFacts(branchId: string) {
    const [branch, content, branchSetting, rules] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: branchId },
        select: { name: true, address: true, phone: true, timezone: true, vatEnabled: true, taxRate: true, serviceChargeEnabled: true, serviceChargeRate: true },
      }),
      this.prisma.websiteContent.findUnique({ where: { branchId }, select: { openingHours: true } }),
      this.prisma.branchSetting.findUnique({ where: { branchId }, select: { openingTime: true, closingTime: true } }),
      this.prisma.chatRuleVersion.findFirst({ where: { branchId }, orderBy: { createdAt: 'desc' } }),
    ]);
    if (!branch) throw new NotFoundException('Branch not found');
    const openingHours = content?.openingHours?.trim() || (branchSetting ? `daily ${branchSetting.openingTime} - ${branchSetting.closingTime}` : null);
    return {
      brand: branch.name,
      address: branch.address || null,
      phone: branch.phone || null,
      timezone: branch.timezone || 'Asia/Dhaka',
      openingHours,
      rules: Array.isArray(rules?.rules) ? (rules!.rules as unknown[]).map(String).filter(Boolean) : [],
      charges: {
        vatPercent: branch.vatEnabled ? Number(branch.taxRate) : 0,
        servicePercent: branch.serviceChargeEnabled ? Number(branch.serviceChargeRate) : 0,
      },
    };
  }

  // ── Incoming message ───────────────────────────────────────────────────────

  async handleIncoming(msg: IncomingMessage): Promise<HandleResult> {
    const settings = await this.getSettings(msg.branchId);
    const mode = msg.isTest ? 'AUTO' : this.modeFor(settings, msg.channel);

    if (msg.externalId && (await this.prisma.chatMessage.findUnique({ where: { externalId: msg.externalId } }))) {
      const conv = await this.prisma.chatConversation.findUnique({
        where: { branchId_channel_externalUserId: { branchId: msg.branchId, channel: msg.channel, externalUserId: msg.externalUserId } },
      });
      return { conversationId: conv?.id ?? '', reply: null, status: 'DUPLICATE' };
    }
    if (mode === 'OFF') return { conversationId: '', reply: null, status: 'OFF' };

    const text = (msg.text ?? '').trim().slice(0, 2000);
    const phone = msg.knownPhone ?? extractPhone(text).phone;
    let conv = await this.prisma.chatConversation.upsert({
      where: { branchId_channel_externalUserId: { branchId: msg.branchId, channel: msg.channel, externalUserId: msg.externalUserId } },
      create: {
        branchId: msg.branchId,
        channel: msg.channel,
        externalUserId: msg.externalUserId,
        customerName: msg.customerName ?? null,
        customerPhone: phone,
        isTest: !!msg.isTest,
      },
      update: {},
    });
    const now = new Date();
    conv = await this.prisma.chatConversation.update({
      where: { id: conv.id },
      data: {
        lastMessageAt: now,
        lastCustomerMessageAt: now,
        ...(phone && phone !== conv.customerPhone ? { customerPhone: phone } : {}),
        ...(!conv.customerName && msg.customerName ? { customerName: msg.customerName } : {}),
        ...(conv.status === 'CLOSED' ? { status: 'BOT' } : {}),
      },
    });
    const files = await this.files.prepare(msg.files);
    const images = files.filter((f) => f.kind === 'IMAGE').map(toAiImage);
    const hasImage = images.length > 0 || !!msg.hasPhoto;
    const label = fileLabel(files) || (msg.unsupported ? '[location or contact]' : '');
    const shown = text || (hasImage ? '[photo]' : msg.voice ? '[voice message]' : msg.sharedPost ? `[shared a post${msg.sharedPost.title ? `: ${msg.sharedPost.title}` : ''}]` : label);
    const saved = await this.prisma.chatMessage.create({
      data: { conversationId: conv.id, sender: 'CUSTOMER', text: shown, hasImage, externalId: msg.externalId ?? null },
    });

    // Test chats are throwaway, so their photos are not kept.
    if (!msg.isTest) await this.files.save(msg.branchId, conv.id, saved.id, files);

    if (!msg.isTest && this.staffHandling(conv, now)) {
      await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { staffUnread: { increment: 1 } } });
      this.notify(msg.branchId, conv.id);
      return { conversationId: conv.id, reply: null, status: 'HUMAN' };
    }

    // Social chats: wait a moment for the rest of a burst, then answer it once.
    // Photos wait too, so "eta koto?" typed right after a photo, or five photos in
    // a row, get one reply. Voice notes, files and shared posts are answered
    // straight away and take anything waiting with them.
    const burst = !msg.isTest && msg.channel !== 'WEB';
    const waits = !msg.voice && !msg.sharedPost && !msg.unsupported;
    if (images.length > 0) this.holdPhotos(saved.id, images);
    if (burst && waits) {
      if (this.burstWaitMs > 0) await wait(this.burstWaitMs);
      const newer = await this.prisma.chatMessage.count({ where: { conversationId: conv.id, sender: 'CUSTOMER', createdAt: { gt: saved.createdAt } } });
      if (newer > 0) return { conversationId: conv.id, reply: null, status: 'MERGED' };
    }

    return this.inTurn(conv.id, async (): Promise<HandleResult> => {
      const current = await this.prisma.chatConversation.findUniqueOrThrow({ where: { id: conv.id } });
      if (!msg.isTest && this.staffHandling(current, new Date())) {
        await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { staffUnread: { increment: 1 } } });
        this.notify(msg.branchId, conv.id);
        return { conversationId: conv.id, reply: null, status: 'HUMAN' };
      }
      const answering = burst ? await this.unanswered(conv.id, saved) : { ids: [saved.id], earlier: [] as string[], photoIds: [] as string[] };
      const combined = [...answering.earlier, text].filter(Boolean).join('\n');
      const photoIds = [...answering.photoIds, ...(hasImage ? [saved.id] : [])];
      const photos: BurstPhotos = { ids: photoIds, images: photoIds.flatMap((id) => this.photos.get(id)?.images ?? []) };
      try {
        return await this.answer(current, settings, mode, msg, combined, { ids: answering.ids, until: saved.createdAt }, photos);
      } finally {
        for (const id of photoIds) this.photos.delete(id);
      }
    });
  }

  private holdPhotos(messageId: string, images: AiImage[]) {
    for (const [id, p] of this.photos) if (Date.now() - p.at > PHOTO_WAIT_MS) this.photos.delete(id);
    this.photos.set(messageId, { images, at: Date.now() });
  }

  private staffHandling(conv: ChatConversation, now: Date): boolean {
    return conv.status === 'HUMAN' || (!!conv.humanUntil && conv.humanUntil > now);
  }

  /** Runs `fn` after any reply already being worked on in the same chat. */
  private async inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.turns.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.turns.get(key) === tail) this.turns.delete(key);
    }
  }

  /** The customer's messages since the last reply (sent or drafted), oldest first, ending with `upTo`. */
  private async unanswered(conversationId: string, upTo: { id: string; createdAt: Date }): Promise<{ ids: string[]; earlier: string[]; photoIds: string[] }> {
    const lastReply = await this.prisma.chatMessage.findFirst({
      where: { conversationId, sender: { in: ['BOT', 'STAFF'] }, status: { in: ['SENT', 'DRAFT'] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const rows = await this.prisma.chatMessage.findMany({
      where: { conversationId, sender: 'CUSTOMER', id: { not: upTo.id }, createdAt: { lte: upTo.createdAt, ...(lastReply ? { gt: lastReply.createdAt } : {}) } },
      orderBy: { createdAt: 'desc' },
      take: BURST_MAX - 1,
      select: { id: true, text: true, hasImage: true },
    });
    rows.reverse();
    return { ids: [...rows.map((r) => r.id), upTo.id], earlier: rows.map((r) => r.text.trim()).filter((t) => t && !PLACEHOLDER.test(t)), photoIds: rows.filter((r) => r.hasImage).map((r) => r.id) };
  }

  private async answer(
    conv: ChatConversation,
    settings: ChatbotSetting,
    mode: ChatbotSetting['webMode'],
    msg: IncomingMessage,
    text: string,
    answering: { ids: string[]; until: Date },
    photos: BurstPhotos,
  ): Promise<HandleResult> {
    const hasImage = photos.ids.length > 0;

    // WhatsApp: stop at the month's limit so replies stay inside Meta's free tier.
    if (msg.channel === 'WHATSAPP' && !msg.isTest) {
      const sent = await this.whatsappSentThisMonth(conv.branchId);
      if (sent >= settings.whatsappMonthlyCap) {
        await this.flagStaff(conv, `WhatsApp monthly limit reached (${sent} of ${settings.whatsappMonthlyCap}). Reply yourself or raise the limit.`, false);
        return { conversationId: conv.id, reply: null, status: 'CAPPED' };
      }
    }

    // WhatsApp: the number is the sender's own, so it counts as verified.
    const notes: string[] = [];
    if (msg.channel === 'WHATSAPP' && !msg.isTest && msg.knownPhone && conv.verifiedPhone !== msg.knownPhone) {
      const verified = await this.verify.markVerified(conv, settings, msg.knownPhone, conv.customerName).catch((err: Error) => {
        this.logger.warn(`WhatsApp customer not linked: ${err.message}`);
        return null;
      });
      if (verified?.coupon) notes.push(this.couponLine(verified, detectLang(text)));
    }

    // A verification code typed into the chat is checked here, with no AI.
    const code = msg.isTest || hasImage || msg.channel === 'WHATSAPP' ? null : codeIn(text);
    if (code) {
      const result = await this.verify.check(conv, settings, code);
      if (result.status !== 'NONE') {
        await this.hideCodes(answering.ids);
        const lang = await this.chatLang(conv.id);
        const lines = [this.checkLine(result, lang)];
        if (result.status === 'OK') {
          const booked = await this.finishPendingBooking(conv, settings, lang);
          if (booked) lines.push(booked);
        }
        return this.deliverBotReply(conv, settings, { text: lines.join('\n\n'), cards: [], source: 'SYSTEM' }, false);
      }
    }

    // A complaint in a private chat: one fixed line, then a person takes over.
    // With a photo too: "found hair in my food" plus the picture is still a complaint.
    const level = complaintLevel(text);
    if (level === 'SERIOUS' || level === 'ORDINARY') {
      if (!msg.isTest) await this.complaints.fromChat(conv, text, level, topicOf(text));
      const result = await this.deliverBotReply(conv, settings, { text: CHAT_COMPLAINT_LINE[detectLang(text)], cards: [], source: 'SYSTEM' }, mode === 'SUGGEST');
      if (!msg.isTest) {
        await this.prisma.chatConversation.update({
          where: { id: conv.id },
          data: { status: 'HUMAN', humanUntil: new Date(Date.now() + settings.humanPauseHours * 3600_000), needsStaff: true, needsStaffReason: `Complaint (${level.toLowerCase()})` },
        });
        this.notify(conv.branchId, conv.id);
      }
      return result;
    }

    // A reply that is just one of the offered booking times: booked with no AI.
    const picked = hasImage ? null : await this.pickOfferedTime(conv, settings, msg, text);
    if (picked) return this.deliverBotReply(conv, settings, picked, mode === 'SUGGEST');

    const output = await this.compose(conv, settings, msg, text, answering, photos);
    if (!msg.isTest) notes.push(...(await this.verificationNotes(conv, settings, msg, text, output)));
    if (notes.length > 0) output.text = [output.text, ...notes].join('\n\n');
    return this.deliverBotReply(conv, settings, output, mode === 'SUGGEST');
  }

  // ── Phone verification ─────────────────────────────────────────────────────

  /**
   * Lines added under the reply: a code was texted to the number the customer
   * just gave, or (Messenger and Instagram, at most twice) the welcome coupon
   * offer for their name and number.
   */
  private async verificationNotes(conv: ChatConversation, settings: ChatbotSetting, msg: IncomingMessage, text: string, output: BotOutput): Promise<string[]> {
    if (!settings.verifyPhoneEnabled || msg.channel === 'WHATSAPP') return [];
    const lang = output.lang ?? detectLang(text);
    const phone = output.phoneHandled ? null : extractPhone(text).phone;
    if (phone && phone !== conv.verifiedPhone) {
      if (!(await this.verify.smsReady(conv.branchId))) return [];
      const started = await this.verify.start(conv, phone, conv.customerName);
      if (started === 'SENT' || started === 'RECENT') return [phrase('codeSent', lang)];
      if (started === 'LIMIT') return [phrase('codeLimit', lang)];
      return [];
    }
    const invite =
      (msg.channel === 'MESSENGER' || msg.channel === 'INSTAGRAM') &&
      settings.welcomeCouponEnabled &&
      output.source === 'AI' &&
      !output.phoneHandled &&
      !conv.verifiedPhone &&
      !conv.customerPhone &&
      !conv.customerId &&
      !conv.needsStaff &&
      conv.numberInvites < MAX_INVITES &&
      (!conv.numberInviteAt || Date.now() - conv.numberInviteAt.getTime() > INVITE_GAP_MS) &&
      !greetingOnly(text);
    if (!invite || !(await this.verify.smsReady(conv.branchId))) return [];
    await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { numberInvites: { increment: 1 }, numberInviteAt: new Date() } });
    return [phrase('numberInvite', lang, { percent: settings.welcomeCouponPercent })];
  }

  private checkLine(result: CheckResult, lang: ReplyLang): string {
    switch (result.status) {
      case 'OK':
        return this.verifiedLine(result.verified, lang);
      case 'WRONG':
        return phrase('codeWrong', lang, { left: result.triesLeft });
      case 'LOCKED':
        return phrase('codeLocked', lang);
      default:
        return phrase('codeExpired', lang);
    }
  }

  private verifiedLine(v: Verified, lang: ReplyLang): string {
    const name = v.name ? (lang === 'bn' ? ` ${v.name}` : `, ${v.name}`) : '';
    const first = phrase(v.returning ? 'verifiedReturning' : 'verified', lang, { name });
    return v.coupon ? `${first} ${this.couponLine(v, lang)}` : first;
  }

  private couponLine(v: Verified, lang: ReplyLang): string {
    const date = v.coupon!.validUntil.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' });
    return phrase('couponSent', lang, { percent: v.coupon!.percent, date });
  }

  /** Customer messages that were only a code are stored as a placeholder. */
  private async hideCodes(ids: string[]) {
    const rows = await this.prisma.chatMessage.findMany({ where: { id: { in: ids } }, select: { id: true, text: true } });
    const codes = rows.filter((r) => codeIn(r.text)).map((r) => r.id);
    if (codes.length > 0) await this.prisma.chatMessage.updateMany({ where: { id: { in: codes } }, data: { text: CODE_PLACEHOLDER } });
  }

  /** The language of the customer's latest real message, for replies to a bare code. */
  private async chatLang(conversationId: string): Promise<ReplyLang> {
    const rows = await this.prisma.chatMessage.findMany({ where: { conversationId, sender: 'CUSTOMER' }, orderBy: { createdAt: 'desc' }, take: 8, select: { text: true } });
    const real = rows.find((r) => /\p{L}/u.test(r.text) && !PLACEHOLDER.test(r.text.trim()));
    return real ? detectLang(real.text) : 'en';
  }

  /** Website card, step 1: text a code to the number the customer typed. */
  async webVerifyStart(branchId: string, sessionId: string, name: string, phone: string) {
    const settings = await this.getSettings(branchId);
    if (!settings.verifyPhoneEnabled || !(await this.verify.smsReady(branchId))) throw new BadRequestException('Phone verification is not available right now');
    const conv = await this.webConversation(branchId, sessionId);
    const started = await this.inTurn(conv.id, () => this.verify.start(conv, phone, name));
    if (started === 'ALREADY') return { status: 'VERIFIED' as const };
    if (started === 'LIMIT') throw new BadRequestException('Too many codes for today. Please try again tomorrow.');
    if (started === 'SMS_FAILED') throw new BadRequestException("We couldn't send the code. Please check the number, or try again later.");
    return { status: 'SENT' as const };
  }

  /** Website card, step 2: check the code; the confirmation also appears in the chat. */
  async webVerifyConfirm(branchId: string, sessionId: string, code: string) {
    const settings = await this.getSettings(branchId);
    const conv = await this.webConversation(branchId, sessionId);
    return this.inTurn(conv.id, async () => {
      const result = await this.verify.check(conv, settings, code);
      if (result.status === 'OK') {
        const lang = await this.chatLang(conv.id);
        const booked = await this.finishPendingBooking(conv, settings, lang);
        const text = [this.verifiedLine(result.verified, lang), booked].filter(Boolean).join('\n\n');
        await this.prisma.chatMessage.create({ data: { conversationId: conv.id, sender: 'BOT', source: 'SYSTEM', text } });
        await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
        this.notify(branchId, conv.id);
        const v = result.verified;
        return { status: 'VERIFIED' as const, name: v.name, returning: v.returning, coupon: v.coupon ? { percent: v.coupon.percent, validUntil: v.coupon.validUntil.toISOString() } : null };
      }
      if (result.status === 'WRONG') throw new BadRequestException(`That code doesn't match. ${result.triesLeft} ${result.triesLeft === 1 ? 'try' : 'tries'} left.`);
      if (result.status === 'LOCKED') throw new BadRequestException('Too many wrong tries. Ask for a new code.');
      if (result.status === 'EXPIRED') throw new BadRequestException('That code has expired. Ask for a new one.');
      throw new BadRequestException('Ask for a code first.');
    });
  }

  private async webConversation(branchId: string, sessionId: string) {
    const conv = await this.prisma.chatConversation.findUnique({ where: { branchId_channel_externalUserId: { branchId, channel: 'WEB', externalUserId: sessionId } } });
    if (!conv) throw new BadRequestException('Send us a message first');
    return conv;
  }

  private async compose(conv: ChatConversation, settings: ChatbotSetting, msg: IncomingMessage, original: string, answering: { ids: string[]; until: Date }, photos: BurstPhotos): Promise<BotOutput> {
    const isTest = !!msg.isTest;
    let text = original;
    const hasPhoto = photos.ids.length > 0;
    const lang = text ? detectLang(text) : await this.chatLang(conv.id);
    if (msg.voice && !text && !hasPhoto) {
      await this.flagStaff(conv, 'Customer sent a voice message', isTest);
      return { text: phrase('voice', lang), cards: [], source: 'SYSTEM' };
    }
    if (msg.unsupported) await this.flagStaff(conv, 'Customer sent a file, location or contact', isTest);
    if (msg.unsupported && !text && !hasPhoto) {
      return { text: settings.fallbackText, cards: [], source: 'SYSTEM' };
    }
    if (hasPhoto) {
      const seen = await this.composeForPhotos(conv, settings, text, photos, lang);
      if ('output' in seen) return seen.output;
      text = [text, seen.note].filter(Boolean).join('\n');
    }
    if (msg.sharedPost) {
      const offer = await this.sharedOffer(conv.branchId, msg.sharedPost);
      const shared = offer ? null : await this.composeForSharedPost(conv, msg.sharedPost, lang);
      if (shared) return shared;
      if (offer) text = [text, `[The customer shared our own Facebook post about this offer: "${offer}"${text ? '' : '. Tell them about it'}]`].filter(Boolean).join('\n');
      else if (!text) text = `[The customer shared a post${msg.sharedPost.title ? `: "${msg.sharedPost.title}"` : ''} and wants to know about it]`;
    }

    const facts = await this.branchFacts(conv.branchId);
    const siteUrl = this.menus.siteUrl();

    const replies = await this.prisma.chatQuickReply.findMany({ where: { branchId: conv.branchId, isActive: true }, orderBy: { priority: 'desc' } });
    // A burst ("vai, kothay apnara? 40 joner party koto?") can hold more than one
    // question, so a keyword answer is only used for a single message.
    const quick = answering.ids.length === 1 && !hasPhoto && text === original ? matchQuickReply(text, replies) : null;
    if (quick) {
      void this.prisma.chatQuickReply.update({ where: { id: quick.id }, data: { hits: { increment: 1 } } }).catch(() => undefined);
      return {
        text: fillPlaceholders(quick.answer, { openingHours: facts.openingHours, address: facts.address, phone: facts.phone, siteUrl, menuUrl: `${siteUrl}/menu`, reservationUrl: `${siteUrl}/reservation` }),
        cards: [],
        source: 'QUICK_REPLY',
      };
    }

    const menu = await this.menus.get(conv.branchId);
    const offers = (await this.offers.current(conv.branchId)).map(offerLine);
    const request = await this.chatRequest(conv, settings, facts, menu, text, answering, offers);
    const allowedAmounts = ownerAmounts(...facts.rules, settings.partyRules, ...offers);
    let lastProblem = 'No AI connection answered';
    const outcome = await this.router.run<AiReply>(conv.branchId, 'CHAT', request, {
      conversationId: conv.id,
      conversationKey: conv.id,
      accept: (result) => {
        const parsed = parseAiReply(result.text, original);
        if (!parsed) {
          lastProblem = 'The AI reply could not be read';
          return null;
        }
        const checked = checkReply(parsed, menu, allowedAmounts);
        if (!checked.ok) {
          lastProblem = checked.reason === 'UNKNOWN_PRICE' ? 'The AI quoted a price that is not on the menu' : checked.reason === 'UNKNOWN_ITEM' ? 'The AI mentioned a dish that is not on the menu' : 'The AI reply was too long';
          return null;
        }
        return checked.reply;
      },
    });

    if (!outcome) {
      await this.flagStaff(conv, lastProblem, isTest);
      if (!isTest) await this.prisma.chatUnanswered.create({ data: { branchId: conv.branchId, conversationId: conv.id, question: text, reason: lastProblem } });
      return { text: settings.fallbackText, cards: [], source: 'FALLBACK' };
    }

    if (!isTest) void this.runShadow(conv, request, menu, allowedAmounts, text);
    const reply = outcome.value;
    const cards = reply.items.map((ref) => menu.byRef.get(ref)).filter((u): u is NonNullable<typeof u> => !!u).map(toCard);
    const extra = await this.applyAction(conv, settings, reply, menu, facts, isTest, text);
    // When the time asked for is not free, the system's line says so on its own:
    // the AI's "sending the request for 6:30" next to it would contradict it.
    const said = extra.replace && extra.text ? extra.text : [reply.reply, extra.text].filter(Boolean).join('\n\n');
    return { text: said, cards: extra.replace ? [] : cards, source: 'AI', lang: reply.lang, phoneHandled: extra.phoneHandled };
  }

  private async chatRequest(
    conv: ChatConversation,
    settings: ChatbotSetting,
    facts: Awaited<ReturnType<ChatbotService['branchFacts']>>,
    menu: MenuSnapshot,
    text: string,
    answering: { ids: string[]; until: Date },
    offers: string[],
  ): Promise<AiRequest> {
    const system = buildSystemPrompt({
      assistantName: settings.assistantName,
      brand: facts.brand,
      address: facts.address,
      phone: facts.phone,
      openingHours: facts.openingHours,
      siteUrl: this.menus.siteUrl(),
      rules: facts.rules,
      partyRules: settings.partyRules,
      menu,
      offers,
      bookingSlots: this.reservations.slotTimes(await this.reservations.getSettings(conv.branchId)),
    });

    // The messages being answered are added below, together, with the context line.
    // Customer messages that came in after them are answered in their own turn.
    const past = await this.prisma.chatMessage.findMany({
      where: { conversationId: conv.id, status: 'SENT', id: { notIn: answering.ids }, OR: [{ sender: { not: 'CUSTOMER' } }, { createdAt: { lte: answering.until } }] },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    const history = past.reverse();
    const messages: AiMessage[] = [];
    for (const m of history) {
      const role = m.sender === 'CUSTOMER' ? 'user' : 'assistant';
      if (messages.length === 0 && role === 'assistant') continue;
      const content = m.sender === 'CUSTOMER' ? `${extractPhone(m.text).masked}${m.hasImage ? (m.photoNote ? ` [photo. ${m.photoNote}]` : ' [sent a photo]') : ''}` : m.text;
      if (content.trim()) messages.push({ role, content });
    }
    const known = conv.customerId && conv.verifiedPhone ? await this.prisma.customer.findUnique({ where: { id: conv.customerId }, select: { totalOrders: true } }) : null;
    const line = contextLine({
      now: new Date(),
      timezone: facts.timezone,
      phoneOnFile: !!conv.customerPhone,
      nameOnFile: conv.customerName,
      phoneVerified: !!conv.verifiedPhone,
      visits: known?.totalOrders ?? null,
    });
    messages.push({ role: 'user', content: `${line}\n${extractPhone(text).masked}` });
    return { system, messages };
  }

  /** The live offer a shared post is about, when the post is one the bot learned an offer from. */
  private async sharedOffer(branchId: string, post: PostRef): Promise<string | null> {
    const ids = [post.postId, ...((post.url ?? '').match(/\d{8,}/g) ?? [])].filter((x): x is string => !!x);
    if (ids.length === 0) return null;
    const offer = (await this.offers.current(branchId)).find((o) => o.postId && ids.some((id) => o.postId === id || o.postId!.endsWith(`_${id}`)));
    return offer?.title ?? null;
  }

  /** A post shared into the chat: our own posts are priced exactly, with no AI. */
  private async composeForSharedPost(conv: ChatConversation, post: PostRef, lang: ReplyLang): Promise<BotOutput | null> {
    const resolved = await this.posts.resolve(conv.branchId, conv.channel === 'INSTAGRAM' ? 'INSTAGRAM' : 'FACEBOOK', post).catch(() => null);
    if (!resolved || resolved.units.length === 0) return null;
    if (resolved.dishCount === 1) {
      const cheapest = resolved.units[0];
      return { text: phrase('sharedPostOne', lang, { name: cheapest.dishName, price: cheapest.price }), cards: resolved.units.slice(0, 3).map(toCard), source: 'SYSTEM' };
    }
    return { text: phrase('visionChoices', lang), cards: resolved.units.slice(0, 5).map(toCard), source: 'SYSTEM' };
  }

  /**
   * A message with photos. A clear dish photo is answered from the menu
   * directly; for anything else the reading becomes a note, and the chat AI
   * answers with it like any other message (`note`). A photo the AI can't
   * read always goes to staff, who can see it in the inbox.
   */
  private async composeForPhotos(
    conv: ChatConversation,
    settings: ChatbotSetting,
    text: string,
    photos: BurstPhotos,
    lang: ReplyLang,
  ): Promise<{ output: BotOutput } | { note: string }> {
    const toStaff = async (reason: string): Promise<{ output: BotOutput } | { note: string }> => {
      await this.flagStaff(conv, reason, conv.isTest);
      if (text) return { note: '[The customer also sent a photo that you cannot see. A team member will look at it. Answer what they wrote; if it depends on the photo, say the team will check the photo and reply here.]' };
      return { output: { text: phrase('photoToStaff', lang), cards: [], source: 'SYSTEM' } };
    };
    if (!settings.visionEnabled) return toStaff('Customer sent a photo');
    if (photos.images.length === 0) return toStaff('Customer sent a photo that could not be downloaded');
    const since = new Date(Date.now() - 24 * 3600_000);
    const recent = await this.prisma.chatMessage.count({ where: { conversationId: conv.id, hasImage: true, photoNote: { not: null }, createdAt: { gte: since } } });
    if (recent >= settings.imageDailyLimit) return toStaff("Customer sent a photo (over the day's limit for the AI)");

    const facts = await this.branchFacts(conv.branchId);
    const menu = await this.menus.get(conv.branchId);
    const images = photos.images.slice(-MAX_PHOTOS_READ);
    const request: AiRequest = {
      system: buildVisionPrompt(facts.brand, menu),
      messages: [{ role: 'user', content: text ? `The customer wrote: ${extractPhone(text).masked}` : 'The customer wrote nothing with it.', images }],
    };
    const outcome = await this.router.run(conv.branchId, 'VISION', request, {
      conversationId: conv.id,
      conversationKey: conv.id,
      accept: (result) => parsePhotoReading(result.text, menu),
    });
    if (!outcome) return toStaff('Photo could not be read by the AI');

    const reading = outcome.value;
    const note = photoNote(reading, menu);
    await this.prisma.chatMessage.updateMany({ where: { id: { in: photos.ids } }, data: { photoNote: note } });

    const asksPrice = !text || classifyComment(text).kind === 'PRICE';
    const [top, second] = reading.matches;
    if (asksPrice && images.length === 1) {
      if (top && top.confidence >= 0.75 && (!second || top.confidence - second.confidence >= 0.2)) {
        const unit = menu.byRef.get(top.ref)!;
        return { output: { text: phrase('visionSure', lang, { name: unit.name, price: unit.price }), cards: [toCard(unit)], source: 'AI' } };
      }
      const likely = reading.matches.filter((m) => m.confidence >= 0.4);
      if (likely.length > 0) {
        return { output: { text: phrase('visionChoices', lang), cards: likely.map((m) => toCard(menu.byRef.get(m.ref)!)), source: 'AI' } };
      }
    }
    return { note: `[The customer sent ${images.length > 1 ? `${images.length} photos` : 'a photo'}. ${note}.${text ? '' : ` They wrote nothing with it. Reply in ${lang === 'bn' ? 'Bangla' : 'English'}.`}]` };
  }

  // ── Actions the AI asked for ──────────────────────────────────────────────

  private async applyAction(
    conv: ChatConversation,
    settings: ChatbotSetting,
    reply: AiReply,
    menu: MenuSnapshot,
    facts: Awaited<ReturnType<ChatbotService['branchFacts']>>,
    isTest: boolean,
    customerText: string,
  ): Promise<{ text: string | null; phoneHandled?: boolean; replace?: boolean }> {
    const action = reply.action;
    if (!action) return { text: null };
    const lang = reply.lang;

    if (action.type === 'handoff') {
      await this.flagStaff(conv, action.reason, isTest);
      if (!isTest) await this.prisma.chatUnanswered.create({ data: { branchId: conv.branchId, conversationId: conv.id, question: customerText, reason: `Handed to staff: ${action.reason}` } });
      return { text: null };
    }

    if (action.type === 'party_quote') {
      const priced = priceParty(action.guests, action.options, menu.byRef, facts.charges);
      const parts: string[] = [];
      if (priced.length > 0) parts.push(formatPartyQuote(action.guests, priced), phrase('estimate', lang));
      if (isTest) {
        parts.push(phrase('testMode', lang));
        return { text: parts.join('\n\n') || null };
      }
      const lead = await this.prisma.chatLead.create({
        data: {
          branchId: conv.branchId,
          conversationId: conv.id,
          name: conv.customerName,
          phone: conv.customerPhone,
          guests: action.guests,
          date: action.date,
          time: action.time,
          occasion: action.occasion,
          quote: priced as unknown as Prisma.InputJsonValue,
        },
      });
      await this.flagStaff(conv, priced.length > 0 ? `Party enquiry: ${action.guests} guests` : `Party enquiry (${action.guests} guests) could not be priced`, false);
      if (action.date && action.time && conv.customerPhone && conv.customerName) {
        // Parties are arranged by staff, so this booking always waits for them.
        const booked = await this.book(conv, settings, { date: action.date, time: action.time, guests: action.guests, name: conv.customerName, occasion: action.occasion }, lang, facts.timezone, { auto: false });
        if (booked.reservationId) await this.prisma.chatLead.update({ where: { id: lead.id }, data: { reservationId: booked.reservationId } });
        parts.push(booked.text);
      }
      return { text: parts.join('\n\n') || null };
    }

    // booking_request
    const name = action.name ?? conv.customerName;
    if (!action.date || !action.time || !action.guests || !name || !conv.customerPhone) return { text: null };
    if (!conv.customerName && action.name) {
      await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { customerName: action.name } });
      conv.customerName = action.name;
    }
    if (isTest) return { text: `${phrase('bookingReceived', lang, { guests: action.guests, date: action.date, time: action.time })}\n${phrase('testMode', lang)}` };
    return this.requestBooking(conv, settings, { date: action.date, time: action.time, guests: action.guests, name, occasion: action.occasion }, lang, facts.timezone);
  }

  /**
   * A complete table request: verify a new number first (the booking waits
   * for the code), else book it. When the time is not free, the offered
   * times are remembered so the customer can just reply with one.
   */
  private async requestBooking(
    conv: ChatConversation,
    settings: ChatbotSetting,
    req: BookingRequest,
    lang: ReplyLang,
    timezone: string,
  ): Promise<{ text: string | null; phoneHandled?: boolean; replace?: boolean }> {
    const remember = async (result: BookResult) => {
      const pending: PendingBooking | null = result.offered ? { ...req, time: result.time ?? req.time, offered: result.offered, savedAt: new Date().toISOString() } : null;
      const held = conv.pendingBooking as unknown as PendingBooking | null;
      if (!pending && !held?.offered) return;
      await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { pendingBooking: pending ? (pending as unknown as Prisma.InputJsonValue) : Prisma.DbNull } });
      conv.pendingBooking = pending as unknown as Prisma.JsonValue;
    };

    // A new number is checked by SMS code first; the booking waits for the code.
    if (!this.phoneVerified(conv) && (await this.canVerify(conv, settings))) {
      const check = await this.book(conv, settings, req, lang, timezone, { dryRun: true });
      if (!check.ready) {
        await remember(check);
        return { text: check.text, replace: check.replace };
      }
      if (await this.askForCode(conv, req.name)) {
        const pending: PendingBooking = { ...req, time: check.time ?? req.time, savedAt: new Date().toISOString() };
        await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { pendingBooking: pending as unknown as Prisma.InputJsonValue } });
        conv.pendingBooking = pending as unknown as Prisma.JsonValue;
        return { text: phrase('bookingAfterCode', lang, { guests: req.guests, when: bookingWhen(req.date, pending.time, lang) }), phoneHandled: true };
      }
      // No code could be sent today: the request waits for staff, as before verification existed.
      const booked = await this.book(conv, settings, req, lang, timezone);
      await remember(booked);
      return { text: booked.text, phoneHandled: true, replace: booked.replace };
    }
    const booked = await this.book(conv, settings, req, lang, timezone);
    await remember(booked);
    return { text: booked.text, replace: booked.replace };
  }

  /**
   * The customer answers the offered times with just a time ("19.30",
   * "রাত ৭:৩০"): it is checked and booked straight away, with no AI, so a
   * model that forgets to send the request again can't lose the booking.
   */
  private async pickOfferedTime(conv: ChatConversation, settings: ChatbotSetting, msg: IncomingMessage, text: string): Promise<BotOutput | null> {
    const held = conv.pendingBooking as unknown as PendingBooking | null;
    if (!held?.offered || Date.now() - Date.parse(held.savedAt) > PENDING_BOOKING_MS || !conv.customerPhone) return null;
    const said = timeOnlyMessage(text);
    if (!said) return null;
    const time = inOpeningHours(said, held.offered);
    const lang = await this.chatLang(conv.id);
    if (msg.isTest) return { text: `${phrase('bookingReceived', lang, { guests: held.guests, date: held.date, time })}\n${phrase('testMode', lang)}`, cards: [], source: 'SYSTEM' };
    const facts = await this.branchFacts(conv.branchId);
    const { date, guests, name, occasion } = held;
    const out = await this.requestBooking(conv, settings, { date, time, guests, name, occasion }, lang, facts.timezone);
    return out.text ? { text: out.text, cards: [], source: 'SYSTEM', lang, phoneHandled: out.phoneHandled } : null;
  }

  /** The number on file is the one the customer verified. */
  private phoneVerified(conv: ChatConversation): boolean {
    return !!conv.verifiedPhone && conv.verifiedPhone === conv.customerPhone;
  }

  /** WhatsApp numbers are verified by WhatsApp itself; elsewhere a code needs SMS. */
  private async canVerify(conv: ChatConversation, settings: ChatbotSetting): Promise<boolean> {
    return settings.verifyPhoneEnabled && conv.channel !== 'WHATSAPP' && (await this.verify.smsReady(conv.branchId));
  }

  /** A code for the number on file: the one already on its way, or a new one. False when none can be sent. */
  private async askForCode(conv: ChatConversation, name: string): Promise<boolean> {
    const open = await this.verify.open(conv.id);
    if (open && open.phone === conv.customerPhone && open.expiresAt > new Date() && open.attempts < MAX_TRIES) return true;
    const started = await this.verify.start(conv, conv.customerPhone!, name);
    return started === 'SENT' || started === 'RECENT';
  }

  /** Right after a correct code: book the table the customer asked for while unverified. */
  private async finishPendingBooking(conv: ChatConversation, settings: ChatbotSetting, lang: ReplyLang): Promise<string | null> {
    const pending = conv.pendingBooking as unknown as PendingBooking | null;
    // Free times on offer are not a booking yet: the customer still has to pick one.
    if (!pending || pending.offered) return null;
    await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { pendingBooking: Prisma.DbNull } });
    conv.pendingBooking = null;
    if (!this.phoneVerified(conv) || Date.now() - Date.parse(pending.savedAt) > PENDING_BOOKING_MS) return null;
    const facts = await this.branchFacts(conv.branchId);
    const booked = await this.book(conv, settings, pending, lang, facts.timezone);
    return booked.text;
  }

  /**
   * Turns a complete booking request into a reservation, after a live slot
   * check. A verified number gets it CONFIRMED straight away up to the guest
   * limit; anything else is PENDING for staff. `dryRun` only checks the slot.
   */
  private async book(
    conv: ChatConversation,
    chat: ChatbotSetting,
    req: { date: string; time: string; guests: number; name: string; occasion: string | null },
    lang: ReplyLang,
    timezone: string,
    opts: { dryRun?: boolean; auto?: boolean } = {},
  ): Promise<BookResult> {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const asked = normalizeTime(req.time);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.date) || req.date < today || !asked) {
      await this.flagStaff(conv, 'Booking request with an unclear date or time', false);
      return { text: phrase('largeParty', lang, { guests: req.guests }) };
    }
    const settings = await this.reservations.getSettings(conv.branchId);
    // "6.30" with no am or pm at a restaurant that opens at noon means the evening.
    const time = inOpeningHours(asked, this.reservations.slotTimes(settings));

    const lead = (reservationId?: string) =>
      this.prisma.chatLead.create({
        data: { branchId: conv.branchId, conversationId: conv.id, name: req.name, phone: conv.customerPhone, guests: req.guests, date: req.date, time, occasion: req.occasion, reservationId: reservationId ?? null },
      });

    if (req.guests > settings.reservationMaxPersonsPerSlot) {
      await lead();
      await this.flagStaff(conv, `Booking for ${req.guests} guests (more than one slot holds)`, false);
      return { text: phrase('largeParty', lang, { guests: req.guests }) };
    }

    const nowTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const slots = (await this.reservations.getAvailableSlots(conv.branchId, req.date)).filter((s) => req.date > today || s.time > nowTime);
    const fits = (s: (typeof slots)[number]) => !s.isFull && s.availableBookings > 0 && s.availablePersons >= req.guests;
    const chosen = slots.find((s) => s.time === time);
    const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const offer = () => {
      const open = slots.filter(fits).sort((a, b) => Math.abs(minutes(a.time) - minutes(time)) - Math.abs(minutes(b.time) - minutes(time)));
      return open.slice(0, 6).map((s) => s.time).sort();
    };
    if (!chosen || !fits(chosen)) {
      const choices = offer();
      if (choices.length === 0) {
        await lead();
        await this.flagStaff(conv, `No free slot for ${req.guests} guests on ${req.date}`, false);
        return { text: phrase('noSlots', lang, { guests: req.guests, date: bookingDay(req.date, lang) }), replace: true, time };
      }
      return { text: this.slotChoicesText(req.date, time, choices, lang), replace: true, offered: choices, time };
    }
    if (opts.dryRun) return { text: '', ready: true, time };

    const autoOn = opts.auto !== false && chat.bookingAutoConfirm && this.phoneVerified(conv);
    const confirmed = autoOn && req.guests <= chat.bookingAutoConfirmMaxGuests;
    try {
      const customer = await this.customers.createFromPos(conv.branchId, { phone: conv.customerPhone!, name: req.name });
      if (!conv.customerId) {
        await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { customerId: customer.id } });
        conv.customerId = customer.id;
      }
      const reservation = await this.reservations.create(
        conv.branchId,
        {
          customerName: req.name,
          customerPhone: conv.customerPhone!,
          customerId: customer.id,
          date: req.date,
          timeSlot: time,
          partySize: req.guests,
          notes: [
            `Booked through the chat assistant (${conv.channel.toLowerCase()})`,
            confirmed ? 'Confirmed automatically: verified number. Assign a table' : null,
            req.occasion ? `Occasion: ${req.occasion}` : null,
          ].filter(Boolean).join('. '),
          // The customer has not seen the terms in chat; when the branch has terms, staff take it from here.
          agreedTerms: !settings.reservationTermsOfService,
        },
        { confirmed },
      );
      if (confirmed) {
        return { text: phrase('bookingConfirmed', lang, { guests: req.guests, when: bookingWhen(req.date, time, lang), name: req.name }), reservationId: reservation.id };
      }
      if (autoOn) {
        // Verified, but too many guests to confirm without a person: staff decide.
        await lead(reservation.id);
        await this.flagStaff(conv, `Booking for ${req.guests} guests to confirm (${req.date} ${time})`, false);
      }
      return { text: phrase('bookingReceived', lang, { guests: req.guests, date: req.date, time }), reservationId: reservation.id };
    } catch (err) {
      if (err instanceof ConflictException) {
        const choices = offer().filter((t) => t !== time);
        if (choices.length > 0) return { text: this.slotChoicesText(req.date, time, choices, lang), replace: true, offered: choices, time };
      }
      this.logger.warn(`Chat booking failed: ${(err as Error).message}`);
      await lead();
      await this.flagStaff(conv, err instanceof BadRequestException ? 'Booking needs staff (terms or details)' : 'Booking request could not be saved', false);
      return { text: phrase('largeParty', lang, { guests: req.guests }) };
    }
  }

  /** "Sorry, 6:30 pm is not available. Free times on Monday 16 Nov: 6:00 pm, 7:30 pm. …" */
  private slotChoicesText(date: string, time: string, choices: string[], lang: ReplyLang): string {
    return phrase('slotChoices', lang, { time: slotClock(time, lang), date: bookingDay(date, lang), slots: choices.map((t) => slotClock(t, lang)).join(', ') });
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  private async deliverBotReply(conv: ChatConversation, settings: ChatbotSetting, output: BotOutput, suggestOnly: boolean): Promise<HandleResult> {
    let text = output.text;
    if (conv.channel !== 'WEB' && !suggestOnly) {
      const spokeBefore = await this.prisma.chatMessage.count({ where: { conversationId: conv.id, sender: 'BOT', status: 'SENT' } });
      if (spokeBefore === 0) text = `${text}\n\n- ${settings.assistantName} (automated)`;
    }
    await this.prisma.chatMessage.create({
      data: {
        conversationId: conv.id,
        sender: 'BOT',
        source: output.source,
        status: suggestOnly ? 'DRAFT' : 'SENT',
        text,
        cards: output.cards.length > 0 ? (output.cards as unknown as Prisma.InputJsonValue) : undefined,
      },
    });
    await this.prisma.chatConversation.update({
      where: { id: conv.id },
      data: {
        lastMessageAt: new Date(),
        ...(suggestOnly ? { needsStaff: true, needsStaffReason: conv.needsStaffReason ?? 'Reply waiting for approval', staffUnread: { increment: 1 } } : {}),
      },
    });
    this.notify(conv.branchId, conv.id);
    if (suggestOnly) {
      if (!conv.isTest) void this.pushStaff(conv, 'reply waiting for approval');
      return { conversationId: conv.id, reply: null, status: 'DRAFTED' };
    }
    if (conv.channel !== 'WEB') {
      try {
        await this.sendToChannel(conv, text, output.cards);
      } catch (err) {
        this.logger.warn(`Reply to ${conv.channel} not delivered: ${(err as Error).message}`);
        await this.flagStaff(conv, `Reply could not be sent: ${(err as Error).message.replace(/^[A-Z_]+:\s*/, '')}`, false);
      }
    }
    return { conversationId: conv.id, reply: { ...output, text }, status: 'REPLIED' };
  }

  /**
   * Website messages are fetched by the chat widget, so nothing is pushed.
   * Messenger and Instagram go through the Page's Send API, only inside
   * Meta's 24-hour window after the customer's last message.
   */
  async sendToChannel(conv: ChatConversation, text: string, cards: MenuCard[]): Promise<void> {
    if (conv.channel === 'WEB') return;
    const last = conv.lastCustomerMessageAt;
    if (!last || Date.now() - last.getTime() > 24 * 3600_000) {
      throw new BadRequestException("OUTSIDE_WINDOW: Meta allows replies only within 24 hours of the customer's last message. Ask them to message again, or call them.");
    }
    if (conv.channel === 'WHATSAPP') return this.sendWhatsApp(conv, text, cards);
    const auth = await this.metaAccounts.auth(conv.branchId);
    if (!auth) throw new BadRequestException('META_NOT_CONNECTED: connect the Facebook Page in Chat Assistant → Connect first');
    try {
      await this.meta.sendText(auth, { id: conv.externalUserId }, text);
    } catch (err) {
      throw new BadRequestException(err instanceof MetaError && err.needsReconnect ? 'META_RECONNECT: Facebook rejected the Page token. Reconnect in Chat Assistant → Connect.' : `Facebook: ${(err as Error).message}`);
    }
    if (cards.length > 0) {
      await this.meta.sendCards(auth, { id: conv.externalUserId }, cards, `${this.menus.siteUrl()}/reservation`).catch((err: Error) => this.logger.warn(`Dish cards not sent: ${err.message}`));
    }
  }

  /**
   * WhatsApp bills per message beyond the free tier, so each reply is one
   * message: the dish photo with the text as its caption when it fits,
   * otherwise text with the dishes listed.
   */
  private async sendWhatsApp(conv: ChatConversation, text: string, cards: MenuCard[]) {
    const bs = await this.prisma.branchSetting.findUnique({ where: { branchId: conv.branchId }, select: { whatsappPhoneNumberId: true, whatsappAccessToken: true } });
    if (!bs?.whatsappPhoneNumberId || !bs.whatsappAccessToken) {
      throw new BadRequestException('WHATSAPP_NOT_CONNECTED: add the WhatsApp number in Settings → WhatsApp first');
    }
    const auth = { phoneNumberId: bs.whatsappPhoneNumberId, accessToken: bs.whatsappAccessToken.trim(), to: conv.externalUserId };
    const list = cards.slice(0, 5).map((c) => `• ${c.name}: ৳${c.price.toLocaleString('en-US')}${c.wasPrice != null ? ` (regular ৳${c.wasPrice.toLocaleString('en-US')})` : ''}\n${c.url}`).join('\n');
    const body = list ? `${text}\n\n${list}` : text;
    try {
      const photo = cards[0]?.imageUrl;
      if (photo && /^https:\/\//.test(photo) && body.length <= 1024) await this.whatsApp.sendImage({ ...auth, link: photo, caption: body });
      else await this.whatsApp.sendText({ ...auth, body });
    } catch (err) {
      throw new BadRequestException(`WhatsApp: ${(err as Error).message.replace(/^WhatsApp API:\s*/, '')}`);
    }
  }

  /** Bot and staff replies on WhatsApp this calendar month, in the branch's time zone. */
  async whatsappSentThisMonth(branchId: string): Promise<number> {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { timezone: true } });
    return this.prisma.chatMessage.count({
      where: { sender: { in: ['BOT', 'STAFF'] }, status: 'SENT', createdAt: { gte: monthStart(branch?.timezone || 'Asia/Dhaka') }, conversation: { branchId, channel: 'WHATSAPP', isTest: false } },
    });
  }

  /** Staff replied from Meta Business Suite or the Page inbox: record it and keep the bot quiet. */
  async recordStaffEcho(branchId: string, channel: ChatChannel, externalUserId: string, text: string, externalId: string | null) {
    if (externalId && (await this.prisma.chatMessage.findUnique({ where: { externalId } }))) return;
    const conv = await this.prisma.chatConversation.findUnique({ where: { branchId_channel_externalUserId: { branchId, channel, externalUserId } } });
    if (!conv) return;
    const settings = await this.getSettings(branchId);
    await this.prisma.chatMessage.create({ data: { conversationId: conv.id, sender: 'STAFF', source: 'STAFF', text: text || '[attachment]', externalId } });
    await this.prisma.chatConversation.update({
      where: { id: conv.id },
      data: { status: 'HUMAN', humanUntil: new Date(Date.now() + settings.humanPauseHours * 3600_000), needsStaff: false, needsStaffReason: null, staffUnread: 0, lastMessageAt: new Date() },
    });
    await this.prisma.chatMessage.updateMany({ where: { conversationId: conv.id, status: 'DRAFT' }, data: { status: 'DISCARDED' } });
    this.notify(branchId, conv.id);
  }

  async flagStaff(conv: ChatConversation, reason: string, isTest: boolean) {
    if (isTest) return;
    await this.prisma.chatConversation.update({ where: { id: conv.id }, data: { needsStaff: true, needsStaffReason: reason.slice(0, 200), staffUnread: { increment: 1 } } });
    conv.needsStaff = true;
    conv.needsStaffReason = reason;
    this.notify(conv.branchId, conv.id);
    void this.pushStaff(conv, reason);
  }

  /** Phone notification for the staff chat app: who and why, never what the customer wrote. */
  pushStaff(conv: ChatConversation, reason: string) {
    const channel = { WEB: 'website', MESSENGER: 'Messenger', INSTAGRAM: 'Instagram', WHATSAPP: 'WhatsApp' }[conv.channel];
    const who = conv.customerName?.trim() || 'A customer';
    return this.push.notifyBranch(conv.branchId, { title: `${who} needs a reply`, body: `${channel}: ${reason}`.slice(0, 160), url: `/chat/${conv.id}`, tag: `chat-${conv.id}` }, conv.id);
  }

  notify(branchId: string, conversationId: string) {
    try {
      this.ws.emitToBranch(branchId, 'chat:updated', { conversationId });
    } catch {
      /* the inbox also refreshes on a timer */
    }
  }

  /** Trial model: drafts a reply that only the owner sees. Never sent, never blocks the real reply. */
  private async runShadow(conv: ChatConversation, request: AiRequest, menu: MenuSnapshot, allowed: Set<number>, text: string) {
    try {
      const connection = await this.router.shadowConnection(conv.branchId, 'CHAT');
      if (!connection) return;
      const result: AiRunResult = await this.router.call(connection, 'CHAT', request, { conversationId: conv.id, outcome: 'SHADOW' });
      const parsed = parseAiReply(result.text, text);
      const checked = parsed ? checkReply(parsed, menu, allowed) : null;
      const shown = checked?.ok ? checked.reply.reply : `[would have been withheld: ${parsed ? (checked as { reason: string }).reason : 'unreadable reply'}] ${result.text.slice(0, 400)}`;
      await this.prisma.chatMessage.create({
        data: { conversationId: conv.id, sender: 'BOT', source: 'AI', status: 'SHADOW', text: shown, aiConnectionId: connection.id },
      });
    } catch (err) {
      this.logger.debug(`Shadow reply failed: ${(err as Error).message}`);
    }
  }
}

/** Midnight on the 1st of the current month in a time zone, as a UTC instant. */
export function monthStart(timezone: string, now = new Date()): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const localAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  const offset = localAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, 1) - offset);
}
