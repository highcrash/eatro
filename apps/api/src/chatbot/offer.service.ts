import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { ChatOffer } from '@prisma/client';
import type { JwtPayload } from '@restora/types';

import { ActivityLogService } from '../activity-log/activity-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { AiRouterService } from './ai/ai-router.service';
import type { AiRequest } from './ai/ai.types';
import { downloadImage } from './image-fetch';
import { MetaAccountService } from './meta/meta-account.service';
import { MetaClient, PagePost } from './meta/meta.client';
import { addDays, ASSUMED_DAYS, buildOfferPrompt, figuresInCaption, isDay, localDay, parseOffer, ReadOffer } from './offers';

export interface OfferInput {
  title?: string;
  details?: string;
  startsOn?: string | null;
  endsOn?: string | null;
  isActive?: boolean;
  /** Staff looked at an offer read from a post and it is right. */
  approve?: boolean;
}

const MAX_OFFERS_IN_PROMPT = 20;
const POSTS_BACK_DAYS = 30;
/** AI requests per check, so a first run over a month of posts is spread out. */
const POSTS_PER_CHECK = 5;
/** A post the AI can't read is left alone after this many tries. */
const MAX_TRIES = 3;

/**
 * Offers the bot may tell customers about: typed in admin, or read from the
 * restaurant's own Facebook posts every 15 minutes.
 */
@Injectable()
export class OfferService {
  private readonly logger = new Logger(OfferService.name);
  private readonly tries = new Map<string, number>();
  private checking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: AiRouterService,
    private readonly meta: MetaClient,
    private readonly accounts: MetaAccountService,
    private readonly activity: ActivityLogService,
  ) {}

  private async branch(branchId: string) {
    const b = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { name: true, timezone: true } });
    return { name: b?.name ?? '', timezone: b?.timezone || 'Asia/Dhaka' };
  }

  // ── For the bot ───────────────────────────────────────────────────────────

  /** Offers a customer can use today, or that start later. */
  async current(branchId: string): Promise<ChatOffer[]> {
    const today = localDay(new Date(), (await this.branch(branchId)).timezone);
    return this.prisma.chatOffer.findMany({
      where: { branchId, isActive: true, needsReview: false, OR: [{ endsOn: null }, { endsOn: { gte: today } }] },
      orderBy: { createdAt: 'desc' },
      take: MAX_OFFERS_IN_PROMPT,
    });
  }

  // ── Admin ─────────────────────────────────────────────────────────────────

  async list(branchId: string) {
    const [{ timezone }, offers, settings, auth] = await Promise.all([
      this.branch(branchId),
      this.prisma.chatOffer.findMany({ where: { branchId }, orderBy: { createdAt: 'desc' }, take: 200 }),
      this.prisma.chatbotSetting.findUnique({ where: { branchId }, select: { learnOffersFromPosts: true, offersCheckedAt: true, offersCheckError: true } }),
      this.accounts.auth(branchId),
    ]);
    const today = localDay(new Date(), timezone);
    const state = (o: ChatOffer) =>
      o.endsOn && o.endsOn < today ? 'ENDED' : o.needsReview ? 'REVIEW' : !o.isActive ? 'OFF' : o.startsOn && o.startsOn > today ? 'UPCOMING' : 'RUNNING';
    return {
      offers: offers.map((o) => ({ ...o, state: state(o) })),
      pageConnected: !!auth,
      learnFromPosts: settings?.learnOffersFromPosts ?? true,
      checkedAt: settings?.offersCheckedAt ?? null,
      checkError: settings?.offersCheckError ?? null,
    };
  }

  private clean(input: OfferInput, creating: boolean) {
    const data: { title?: string; details?: string; startsOn?: string | null; endsOn?: string | null; isActive?: boolean } = {};
    if (creating || input.title !== undefined) {
      const v = String(input.title ?? '').trim();
      if (!v) throw new BadRequestException('Give the offer a name');
      data.title = v.slice(0, 120);
    }
    if (creating || input.details !== undefined) {
      const v = String(input.details ?? '').trim();
      if (!v) throw new BadRequestException('Write what the customer gets and any conditions');
      data.details = v.slice(0, 1000);
    }
    for (const key of ['startsOn', 'endsOn'] as const) {
      if (input[key] === undefined) continue;
      const v = input[key] || null;
      if (v !== null && !isDay(v)) throw new BadRequestException('Choose a valid date');
      data[key] = v;
    }
    if (input.isActive !== undefined) data.isActive = !!input.isActive;
    return data;
  }

  private checkDates(startsOn: string | null | undefined, endsOn: string | null | undefined) {
    if (startsOn && endsOn && endsOn < startsOn) throw new BadRequestException('The last day is before the first day');
  }

  async create(branchId: string, input: OfferInput, user: JwtPayload) {
    const data = this.clean(input, true);
    this.checkDates(data.startsOn, data.endsOn);
    const row = await this.prisma.chatOffer.create({ data: { ...data, title: data.title!, details: data.details!, branchId } });
    void this.activity.log({ branchId, actor: user, category: 'SETTINGS', action: 'CREATE', entityType: 'ChatOffer', entityId: row.id, entityName: row.title });
    return row;
  }

  async update(branchId: string, id: string, input: OfferInput, user: JwtPayload) {
    const row = await this.prisma.chatOffer.findFirst({ where: { id, branchId } });
    if (!row) throw new NotFoundException('Offer not found');
    const data = this.clean(input, false);
    this.checkDates(data.startsOn !== undefined ? data.startsOn : row.startsOn, data.endsOn !== undefined ? data.endsOn : row.endsOn);
    const edited = data.title !== undefined || data.details !== undefined || data.startsOn !== undefined || data.endsOn !== undefined;
    const after = await this.prisma.chatOffer.update({
      where: { id },
      data: {
        ...data,
        ...(data.endsOn !== undefined && data.endsOn !== row.endsOn ? { endAssumed: false } : {}),
        // Staff saved or approved it, so what it says is theirs now.
        ...(edited || input.approve ? { needsReview: false, editedByStaff: true } : {}),
        // Turning it off is staff's decision too: an edited post must not turn it back on.
        ...(data.isActive === false ? { editedByStaff: true } : {}),
      },
    });
    void this.activity.log({ branchId, actor: user, category: 'SETTINGS', action: 'UPDATE', entityType: 'ChatOffer', entityId: id, entityName: after.title, before: row as unknown as Record<string, unknown>, after: after as unknown as Record<string, unknown> });
    return after;
  }

  async remove(branchId: string, id: string, user: JwtPayload) {
    const row = await this.prisma.chatOffer.findFirst({ where: { id, branchId } });
    if (!row) throw new NotFoundException('Offer not found');
    await this.prisma.chatOffer.delete({ where: { id } });
    void this.activity.log({ branchId, actor: user, category: 'SETTINGS', action: 'DELETE', entityType: 'ChatOffer', entityId: id, entityName: row.title });
    return { ok: true };
  }

  async setLearning(branchId: string, on: boolean) {
    await this.prisma.chatbotSetting.update({ where: { branchId }, data: { learnOffersFromPosts: on } });
    return this.list(branchId);
  }

  async checkNow(branchId: string) {
    if (!(await this.accounts.auth(branchId))) throw new BadRequestException('Connect the Facebook Page in the Connect tab first');
    if (this.checking) throw new BadRequestException('Already checking. Look again in a minute.');
    this.checking = true;
    try {
      await this.checkBranch(branchId);
    } finally {
      this.checking = false;
    }
    return this.list(branchId);
  }

  // ── Watching the Facebook Page ────────────────────────────────────────────

  @Interval(15 * 60_000)
  async watch() {
    if (this.checking) return;
    this.checking = true;
    try {
      const rows = await this.prisma.chatbotSetting.findMany({ where: { learnOffersFromPosts: true }, select: { branchId: true } });
      for (const r of rows) await this.checkBranch(r.branchId);
    } catch (err) {
      this.logger.warn(`Offer check failed: ${(err as Error).message}`);
    } finally {
      this.checking = false;
    }
  }

  private async checkBranch(branchId: string): Promise<void> {
    const auth = await this.accounts.auth(branchId);
    if (!auth) return;
    let error: string | null = null;
    try {
      const posts = await this.meta.recentPosts(auth);
      await this.dropDeleted(branchId, posts);
      const unread = await this.readNew(branchId, posts);
      if (unread > 0) error = `${unread} ${unread === 1 ? 'post' : 'posts'} could not be read by the AI yet; it will try again`;
    } catch (err) {
      error = `Facebook: ${(err as Error).message}`.slice(0, 300);
      this.logger.warn(`Offer check failed: ${(err as Error).message}`);
    }
    await this.prisma.chatbotSetting.updateMany({ where: { branchId }, data: { offersCheckedAt: new Date(), offersCheckError: error } });
  }

  /** A post taken off the Page: its offer stops too. Only posts new enough to be in the list are judged. */
  private async dropDeleted(branchId: string, posts: PagePost[]) {
    if (posts.length === 0) return;
    const oldest = new Date(Math.min(...posts.map((p) => p.createdAt.getTime())));
    await this.prisma.chatOffer.updateMany({
      where: { branchId, source: 'FACEBOOK', isActive: true, postedAt: { gte: oldest }, postId: { notIn: posts.map((p) => p.id) } },
      data: { isActive: false },
    });
  }

  /** Reads posts not read before (or edited since). Returns how many the AI could not read this time. */
  private async readNew(branchId: string, posts: PagePost[]): Promise<number> {
    const since = Date.now() - POSTS_BACK_DAYS * 86_400_000;
    const recent = posts.filter((p) => p.createdAt.getTime() >= since && (p.caption?.trim() || p.imageUrl));
    if (recent.length === 0) return 0;
    const ids = recent.map((p) => p.id);
    const [seen, auto] = await Promise.all([
      this.prisma.chatPostContext.findMany({ where: { postId: { in: ids } }, select: { postId: true, offerCheckedAt: true, offerCaption: true } }),
      // Posts made by the discount auto-poster: the live menu already carries those prices, and stops when they end.
      this.prisma.scheduledFbPost.findMany({ where: { branchId, fbPostId: { not: null } }, select: { fbPostId: true } }),
    ]);
    const done = new Map(seen.filter((s) => s.offerCheckedAt).map((s) => [s.postId, s.offerCaption]));
    const own = new Set(auto.map((a) => a.fbPostId!.split('_').pop()));
    const todo = recent.filter((p) => !own.has(p.id.split('_').pop()) && !(done.has(p.id) && done.get(p.id) === p.caption)).slice(0, POSTS_PER_CHECK);

    let failed = 0;
    const branch = await this.branch(branchId);
    for (const post of todo) {
      const read = await this.readPost(branchId, branch, post);
      if (!read) {
        const n = (this.tries.get(post.id) ?? 0) + 1;
        this.tries.set(post.id, n);
        if (n < MAX_TRIES) {
          failed++;
          continue;
        }
      }
      this.tries.delete(post.id);
      if (read) await this.saveFromPost(branchId, branch.timezone, post, read);
      const mark = { offerCheckedAt: new Date(), offerCaption: post.caption };
      await this.prisma.chatPostContext.upsert({
        where: { postId: post.id },
        create: { branchId, platform: 'FACEBOOK', postId: post.id, caption: post.caption, permalink: post.permalink, ...mark },
        update: mark,
      });
    }
    return failed;
  }

  /** The photo through the "Photo recognition" connections when photo reading is on, else the caption alone. */
  private async readPost(branchId: string, branch: { name: string; timezone: string }, post: PagePost): Promise<ReadOffer | null> {
    const settings = await this.prisma.chatbotSetting.findUnique({ where: { branchId }, select: { visionEnabled: true } });
    const caption = post.caption?.trim();
    const image = settings?.visionEnabled && post.imageUrl ? await downloadImage(post.imageUrl).catch(() => null) : null;
    const system = buildOfferPrompt(branch.name, localDay(new Date(), branch.timezone), localDay(post.createdAt, branch.timezone));
    const content = caption ? `Post caption:\n${caption.slice(0, 3000)}` : 'This post has no caption.';
    const ask = async (job: 'VISION' | 'COMMENT', request: AiRequest) => (await this.router.run(branchId, job, request, { accept: (r) => parseOffer(r.text) }).catch(() => null))?.value ?? null;
    const seen = image ? await ask('VISION', { system, messages: [{ role: 'user', content, images: [image] }] }) : null;
    if (seen) return seen;
    return caption ? ask('COMMENT', { system, messages: [{ role: 'user', content }] }) : null;
  }

  private async saveFromPost(branchId: string, timezone: string, post: PagePost, read: ReadOffer) {
    const existing = await this.prisma.chatOffer.findUnique({ where: { postId: post.id } });
    if (existing?.editedByStaff) return;
    if (!read.isOffer) {
      // The post was edited and no longer has an offer in it.
      if (existing) await this.prisma.chatOffer.update({ where: { id: existing.id }, data: { isActive: false } });
      return;
    }
    const endsOn = read.endsOn ?? addDays(localDay(post.createdAt, timezone), ASSUMED_DAYS);
    if (!existing && endsOn < localDay(new Date(), timezone)) return; // already over
    const data = {
      title: read.title,
      details: read.details,
      startsOn: read.startsOn,
      endsOn,
      endAssumed: !read.endsOn,
      needsReview: !figuresInCaption(read, post.caption),
      isActive: true,
      permalink: post.permalink,
      postedAt: post.createdAt,
    };
    await this.prisma.chatOffer.upsert({ where: { postId: post.id }, create: { ...data, branchId, source: 'FACEBOOK', postId: post.id }, update: data });
  }
}
