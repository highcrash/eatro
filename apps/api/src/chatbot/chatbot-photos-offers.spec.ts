import { ExecutionContext, INestApplication, Module, UnauthorizedException, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createServer, Server } from 'http';
import sharp = require('sharp');

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { SmsService } from '../sms/sms.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { RestoraPosGateway } from '../ws-gateway/restora-pos.gateway';
import { AiRouterService } from './ai/ai-router.service';
import type { AiRequest, AiTarget } from './ai/ai.types';
import { OpenAiCompatibleProvider } from './ai/openai-compatible.provider';
import { ChatFilesService, ChatFileStore } from './chat-files.service';
import { ChatbotAdminService } from './chatbot-admin.service';
import { ChatbotModule } from './chatbot.module';
import { ChatbotScheduler } from './chatbot.scheduler';
import { ChatbotService } from './chatbot.service';
import { buildMenuSnapshot, MenuContextService } from './menu-context';
import { MetaAccountService } from './meta/meta-account.service';
import { MetaWebhookService } from './meta/meta-webhook.service';
import { MetaClient, PagePost } from './meta/meta.client';
import { WhatsAppWebhookService } from './meta/whatsapp-webhook.service';
import { OfferService } from './offer.service';
import { addDays, figuresInCaption, localDay, offerLine, parseOffer } from './offers';
import { parsePhotoReading, photoNote } from './photo-reading';
import { buildSystemPrompt } from './prompt';
import { promisesStaff } from './reply';
import { encryptSecret } from './secrets';
import { createTestBranch, deleteTestBranch } from './test-branch';

jest.setTimeout(60_000);

const emptyMenu = buildMenuSnapshot({ categories: [], items: [] }, 'https://eatrobd.com');
const today = localDay(new Date(), 'Asia/Dhaka');

describe('photos and offers: pure pieces', () => {
  const base = { assistantName: 'A', brand: 'EATRO', address: null, phone: null, openingHours: null, siteUrl: 'https://eatrobd.com', partyRules: null, menu: emptyMenu };

  it('never teaches the bot to deny a facility, and passes on what the owner wrote', () => {
    const p = buildSystemPrompt({ ...base, rules: ['EATRO has a dedicated smoking zone.'] });
    expect(p).not.toContain("We don't have outdoor seating");
    expect(p).toContain('never say we have it and never say we don\'t');
    expect(p).toContain('- EATRO has a dedicated smoking zone.');
    // Naming it as an example of something unknown made a weaker model answer "not sure" despite the rule.
    expect(p).not.toContain('smoking area');
    expect(p).toContain('do not say you are unsure');
  });

  it('puts running offers in the brief, without an end date the post never gave', () => {
    const line = offerLine({ title: 'City Bank', details: '15% off\nmin bill ৳2,000', startsOn: null, endsOn: '2027-01-14', endAssumed: false });
    expect(line).toBe('- City Bank: 15% off min bill ৳2,000 (until 14 January 2027)');
    expect(offerLine({ title: 'X', details: 'y', startsOn: null, endsOn: '2027-01-14', endAssumed: true })).toBe('- X: y');
    expect(buildSystemPrompt({ ...base, rules: [], offers: [line] })).toContain(line);
  });

  it('reads the AI answer about a post and spots figures that are only in the picture', () => {
    const o = parseOffer('```json\n{"offer":true,"title":"BOGO","details":"20% off with BRAC cards","startsOn":null,"endsOn":"2027-02-30"}\n```')!;
    expect(o).toMatchObject({ isOffer: true, title: 'BOGO', endsOn: null });
    expect(figuresInCaption(o, 'BRAC কার্ডে ২০% ছাড়!')).toBe(true);
    expect(figuresInCaption(o, 'Big discount with BRAC cards')).toBe(false);
    expect(parseOffer('{"offer":false}')).toMatchObject({ isOffer: false });
    expect(parseOffer('{"offer":true,"title":""}')).toBeNull();
    expect(parseOffer('sorry')).toBeNull();
  });

  it('turns a photo reading into a note with phone numbers hidden', () => {
    const r = parsePhotoReading('{"description":"A bKash payment screenshot","text":"Sent to 01712345678 ৳500","matches":[{"ref":"#9","confidence":1}]}', emptyMenu)!;
    expect(r.matches).toEqual([]);
    expect(photoNote(r, emptyMenu)).toContain('[phone number]');
    expect(photoNote(r, emptyMenu)).not.toContain('01712345678');
    expect(parsePhotoReading('no json', emptyMenu)).toBeNull();
  });

  it('counts "check with our team" as a promise staff must keep', () => {
    expect(promisesStaff("Let me check that with our team, and they'll reply to you here.")).toBe(true);
    expect(promisesStaff('টিমের সাথে কথা বলে জানাচ্ছি।')).toBe(true);
    expect(promisesStaff('Let me check that for you.')).toBe(false);
  });
});

describe('photos and offers: against the local database', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let chatbot: ChatbotService;
  let admin: ChatbotAdminService;
  let offers: OfferService;
  let hook: MetaWebhookService;
  let waHook: WhatsAppWebhookService;
  let files: ChatFilesService;
  let scheduler: ChatbotScheduler;
  let origin: string;
  let cdn: Server;
  let cdnUrl: string;
  let branchId: string;
  let user: never;
  let dish: string;
  const runId = `p${Date.now().toString(36)}`;
  const PAGE = `8${Date.now()}`;
  const PHONE_ID = `20${Date.now()}`;
  const stored = new Map<string, Buffer>();
  const store = {
    save: jest.fn(async (p: string, d: Buffer) => void stored.set(p, d)),
    read: jest.fn(async (p: string) => stored.get(p)!),
    remove: jest.fn(async (p: string) => void stored.delete(p)),
  };
  const meta = {
    sendText: jest.fn().mockResolvedValue(['mid.out']),
    sendCards: jest.fn().mockResolvedValue(undefined),
    userName: jest.fn().mockResolvedValue('Rafi'),
    recentPosts: jest.fn<Promise<PagePost[]>, []>().mockResolvedValue([]),
    postDetails: jest.fn().mockResolvedValue({ caption: null, permalink: null }),
  };
  const wa = { sendText: jest.fn().mockResolvedValue({}), sendImage: jest.fn().mockResolvedValue({}), downloadMedia: jest.fn() };
  let vision: string | Error;
  let chat: string;
  let postReader: (caption: string) => string;
  const seen: { model: string; request: AiRequest }[] = [];
  const ai = {
    complete: jest.fn(async (t: AiTarget, request: AiRequest) => {
      seen.push({ model: t.model, request });
      const last = request.messages[request.messages.length - 1].content;
      const text = request.system.startsWith('You read posts') ? postReader(last) : t.model === 'eye' ? vision : chat;
      if (text instanceof Error) throw text;
      return { text, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
    }),
    listModels: jest.fn(),
    openRouterKeyInfo: jest.fn(),
  };
  const chatCalls = () => seen.filter((s) => s.model === 'talk');
  const eyeCalls = () => seen.filter((s) => s.model === 'eye');
  const said = () => meta.sendText.mock.calls.map((c) => c[2] as string);
  const conv = (id: string) => prisma.chatConversation.findFirstOrThrow({ where: { branchId, externalUserId: id }, include: { messages: { orderBy: { createdAt: 'asc' }, include: { attachments: true } } } });
  const send = (from: string, mid: string, message: object) =>
    hook.process({ object: 'page', entry: [{ id: PAGE, messaging: [{ sender: { id: from }, recipient: { id: PAGE }, message: { mid: `${runId}-${mid}`, ...message } }] }] } as never);
  const photo = (path = 'photo.png') => ({ type: 'image', payload: { url: `${cdnUrl}/${path}` } });
  const reply = (text: string, action: object | null = null) => JSON.stringify({ lang: 'en', reply: text, items: [], action });

  beforeAll(async () => {
    const png = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#c15c58' } }).png().toBuffer();
    cdn = createServer((req, res) => {
      if (req.url?.includes('missing')) return void res.writeHead(404).end();
      const type = req.url?.endsWith('.pdf') ? 'application/pdf' : req.url?.endsWith('.html') ? 'text/html' : req.url?.endsWith('.mp4') ? 'audio/mp4' : 'image/png';
      res.writeHead(200, { 'content-type': type }).end(type === 'image/png' ? png : Buffer.from('data'));
    });
    await new Promise<void>((r) => cdn.listen(0, '127.0.0.1', r));
    cdnUrl = `http://127.0.0.1:${(cdn.address() as { port: number }).port}`;

    @Module({ imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env.local', '.env'] }), ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1000 }]), ChatbotModule] })
    class TestModule {}
    const ref = await Test.createTestingModule({ imports: [TestModule] })
      .overrideProvider(RestoraPosGateway).useValue({ emitToBranch: jest.fn() })
      .overrideProvider(SmsService).useValue({ sendSms: jest.fn() })
      .overrideProvider(WhatsAppService).useValue(wa)
      .overrideProvider(MetaClient).useValue(meta)
      .overrideProvider(OpenAiCompatibleProvider).useValue(ai)
      .overrideProvider(ChatFileStore).useValue(store)
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; user?: unknown }>();
          if (!req.headers['x-test-role']) throw new UnauthorizedException();
          req.user = { sub: 'nobody', role: req.headers['x-test-role'], branchId: req.headers['x-test-branch'] ?? branchId };
          return true;
        },
      })
      .compile();
    app = ref.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    origin = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/api/v1`;
    prisma = ref.get(PrismaService);
    chatbot = ref.get(ChatbotService);
    chatbot.burstWaitMs = 0;
    ref.get(AiRouterService).retryDelayMs = 0;
    admin = ref.get(ChatbotAdminService);
    offers = ref.get(OfferService);
    hook = ref.get(MetaWebhookService);
    waHook = ref.get(WhatsAppWebhookService);
    files = ref.get(ChatFilesService);
    scheduler = ref.get(ChatbotScheduler);

    branchId = await createTestBranch(prisma, `photos ${runId}`);
    const owner = await prisma.staff.findFirstOrThrow({ where: { role: 'OWNER', isActive: true } });
    user = { sub: owner.id, role: 'OWNER', branchId } as never;
    await chatbot.getSettings(branchId);
    await prisma.chatbotSetting.update({ where: { branchId }, data: { messengerMode: 'AUTO', whatsappMode: 'AUTO', visionEnabled: true, verifyPhoneEnabled: false, imageDailyLimit: 5 } });
    await prisma.branchSetting.create({ data: { branchId, fbPageId: PAGE, fbPageAccessToken: 't', whatsappPhoneNumberId: PHONE_ID, whatsappAccessToken: 'w' } });
    const key = ref.get(MetaAccountService).key();
    const make = (model: string, supportsVision: boolean) =>
      prisma.aiConnection.create({ data: { branchId, name: model, provider: 'OPENAI_COMPATIBLE', apiKeyEnc: encryptSecret('sk', key), model, supportsVision, selfTestScore: 100 } });
    const [talk, eye] = [await make('talk', false), await make('eye', true)];
    await prisma.aiRoute.createMany({ data: [{ branchId, job: 'CHAT', connectionIds: [talk.id] }, { branchId, job: 'COMMENT', connectionIds: [talk.id] }, { branchId, job: 'VISION', connectionIds: [eye.id] }] });
    const category = await prisma.menuCategory.create({ data: { branchId, name: 'Mains' } });
    dish = `Naga Chicken ${runId}`;
    await prisma.menuItem.create({ data: { branchId, categoryId: category.id, name: dish, type: 'FOOD', price: 39_500 } });
    ref.get(MenuContextService).clear();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    seen.length = 0;
    vision = '{"description":"A red square","text":null,"matches":[]}';
    chat = reply('Nice photo! How can I help?');
    postReader = () => '{"offer":false}';
  });

  afterAll(async () => {
    await deleteTestBranch(prisma, branchId);
    await app.close();
    await new Promise((r) => cdn.close(r));
  });

  it('keeps the photo for staff, resized and private', async () => {
    await send('u1', '1', { attachments: [photo()] });
    const c = await conv('u1');
    const a = c.messages[0].attachments[0];
    expect(a).toMatchObject({ kind: 'IMAGE', mimeType: 'image/jpeg' });
    const shape = await sharp(stored.get(a.storagePath)!).metadata();
    expect([shape.format, shape.width, shape.height]).toEqual(['jpeg', 1600, 800]);

    const shown = await admin.conversation(branchId, c.id);
    expect(shown.messages[0].attachments).toEqual([{ id: a.id, kind: 'IMAGE', mimeType: 'image/jpeg', fileName: 'photo.png', size: a.size }]);
    expect(JSON.stringify(shown)).not.toContain(a.storagePath);
    expect((await files.open(branchId, a.id)).inline).toBe(true);
    await expect(files.open('another-branch', a.id)).rejects.toThrow('File not found');
    const get = (headers: Record<string, string>) => fetch(`${origin}/chatbot/attachments/${a.id}`, { headers });
    expect((await get({})).status).toBe(401);
    expect((await get({ 'x-test-role': 'CASHIER' })).status).toBe(403); // "Can handle chats" is off
    expect((await get({ 'x-test-role': 'OWNER', 'x-test-branch': 'other' })).status).toBe(404);
    const ok = await get({ 'x-test-role': 'MANAGER' });
    expect([ok.status, ok.headers.get('content-type'), ok.headers.get('x-content-type-options')]).toEqual([200, 'image/jpeg', 'nosniff']);
    expect((await ok.arrayBuffer()).byteLength).toBe(a.size);
  });

  it('answers a clear dish photo from the menu, and anything else through the chat AI', async () => {
    vision = '{"description":"Spicy chicken","text":null,"matches":[{"ref":"#1","confidence":0.95}]}';
    await send('u2', '2', { attachments: [photo()] });
    expect(said()[0]).toContain(`This looks like our ${dish}: ৳395.`);
    expect(chatCalls()).toHaveLength(0);

    meta.sendText.mockClear();
    vision = '{"description":"A bKash payment screenshot","text":"৳500 to 01712345678","matches":[]}';
    chat = reply('Thank you! Our team will check it.', { type: 'handoff', reason: 'Payment screenshot' });
    await send('u2', '3', { attachments: [photo()] });
    const asked = chatCalls()[0].request.messages.at(-1)!.content;
    expect(asked).toContain('It shows: A bKash payment screenshot');
    expect(asked).not.toContain('01712345678');
    expect(said()).toEqual(['Thank you! Our team will check it.']);
    const c = await conv('u2');
    expect(c.needsStaffReason).toBe('Payment screenshot');
    expect(c.messages.filter((m) => m.hasImage).every((m) => m.photoNote)).toBe(true);

    // The next question still knows what the photo was.
    await send('u2', '4', { text: 'did you get it?' });
    expect(JSON.stringify(chatCalls().at(-1)!.request.messages)).toContain('A bKash payment screenshot');
  });

  it('gives one reply to several photos and the question typed after them', async () => {
    chatbot.burstWaitMs = 500;
    const events = [send('u3', '5', { attachments: [photo()] })];
    await new Promise((r) => setTimeout(r, 120));
    events.push(send('u3', '6', { attachments: [photo(), photo()] }));
    await new Promise((r) => setTimeout(r, 120));
    events.push(send('u3', '7', { text: 'can you make something like these for a party?' }));
    await Promise.all(events);
    chatbot.burstWaitMs = 0;
    expect(eyeCalls()).toHaveLength(1);
    expect(eyeCalls()[0].request.messages[0].images).toHaveLength(3);
    expect(said()).toHaveLength(1);
    expect(chatCalls()[0].request.messages.at(-1)!.content).toMatch(/something like these for a party\?[\s\S]*3 photos/);
    expect((await conv('u3')).messages.flatMap((m) => m.attachments)).toHaveLength(3);
  });

  it('passes an unreadable photo to staff but still answers the words with it', async () => {
    vision = new Error('Provider returned error');
    await send('u4', '8', { attachments: [photo()] });
    expect(said()[0]).toContain("I've passed it to our team");
    expect((await conv('u4')).needsStaffReason).toBe('Photo could not be read by the AI');

    meta.sendText.mockClear();
    await send('u4', '9', { text: 'are you open on Friday evening for ten people', attachments: [photo('missing.png')] });
    expect(chatCalls().at(-1)!.request.messages.at(-1)!.content).toContain('a photo that you cannot see');
    expect(said()).toHaveLength(1);
  });

  it('treats a complaint with a photo as a complaint', async () => {
    await send('u5', '10', { text: 'found a hair in my food', attachments: [photo()] });
    expect((await conv('u5')).needsStaffReason).toBe('Complaint (serious)');
    expect(eyeCalls()).toHaveLength(0);
  });

  it('keeps voice notes and files; a web page is only ever offered as a download', async () => {
    await send('u6', '11', { attachments: [{ type: 'audio', payload: { url: `${cdnUrl}/voice.mp4` } }] });
    expect(said()[0]).toContain("can't listen to voice messages");
    await send('u6', '12', { attachments: [{ type: 'file', payload: { url: `${cdnUrl}/page.html` } }] });
    const c = await conv('u6');
    const all = c.messages.flatMap((m) => m.attachments);
    expect(all.map((a) => a.kind)).toEqual(['AUDIO', 'FILE']);
    expect(c.messages.find((m) => m.attachments[0]?.kind === 'FILE')!.text).toBe('[file: page.html]');
    expect(c.needsStaffReason).toBe('Customer sent a file, location or contact');
    expect(await files.open(branchId, all[1].id)).toMatchObject({ inline: false, mimeType: 'application/octet-stream' });
  });

  it('WhatsApp: a photo sent as a document is read as a photo', async () => {
    wa.downloadMedia.mockResolvedValue({ mimeType: 'image/png', data: await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer() });
    await waHook.process({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: PHONE_ID }, messages: [{ from: '8801799999999', id: `${runId}-w1`, type: 'document', document: { id: 'd1', mime_type: 'image/png', filename: 'menu.png' } }] } }] }] } as never);
    expect(eyeCalls()).toHaveLength(1);
    expect((await conv('8801799999999')).messages[0].attachments[0]).toMatchObject({ kind: 'IMAGE', fileName: 'menu.png' });
  });

  it('deletes the files together with old chats', async () => {
    const c = await conv('u1');
    const path = c.messages[0].attachments[0].storagePath;
    await prisma.chatConversation.update({ where: { id: c.id }, data: { lastMessageAt: new Date(Date.now() - 91 * 86_400_000) } });
    const convs = await prisma.chatConversation.count({ where: { branchId } });
    // Only this branch: the nightly job covers every branch in the local database.
    const all = jest.spyOn(prisma.chatbotSetting, 'findMany').mockResolvedValue([{ branchId, retentionDays: 90 }] as never);
    await scheduler.purgeOldChats();
    all.mockRestore();
    expect(stored.has(path)).toBe(false);
    expect(await prisma.chatConversation.count({ where: { branchId } })).toBe(convs - 1);
  });

  it('tells customers about offers written in admin, only while they run', async () => {
    const live = await offers.create(branchId, { title: 'City Bank Amex', details: '15% off, up to ৳1,000, minimum bill ৳2,000', endsOn: addDays(today, 5) }, user);
    await offers.create(branchId, { title: 'Old Eid deal', details: 'Free dessert', endsOn: addDays(today, -1) }, user);
    await expect(offers.create(branchId, { title: 'x', details: 'y', startsOn: '2027-01-05', endsOn: '2027-01-01' }, user)).rejects.toThrow('before the first day');
    chat = reply('Yes! 15% off with City Bank Amex, up to ৳1,000 on bills over ৳2,000.');
    await send('u7', '13', { text: 'any card offer now?' });
    expect(chatCalls()[0].request.system).toContain('City Bank Amex: 15% off');
    expect(chatCalls()[0].request.system).not.toContain('Old Eid deal');
    expect(said()[0]).toContain('up to ৳1,000'); // the price check accepts the offer's own figures
    await offers.update(branchId, live.id, { isActive: false }, user);
    expect(await offers.current(branchId)).toEqual([]);
  });

  it('learns offers from Facebook posts and keeps up with edits and deletions', async () => {
    const post = (id: string, caption: string | null, daysAgo = 1): PagePost => ({ id: `${PAGE}_${runId}${id}`, caption, permalink: `https://fb.test/${id}`, imageUrl: `${cdnUrl}/poster.png`, createdAt: new Date(Date.now() - daysAgo * 86_400_000) });
    let list = [post('a', '20% off with BRAC Bank cards'), post('b', 'Surprise for you!'), post('c', 'Good morning Dhaka'), post('d', 'Auto discount post'), post('e', 'Ramadan 25% off', 20)];
    meta.recentPosts.mockImplementation(async () => list);
    await prisma.scheduledFbPost.create({ data: { branchId, status: 'POSTED', scheduledAt: new Date(), fbPostId: list[3].id, message: 'x', imagePath: 'x' } });
    vision = new Error('unused');
    postReader = (c) =>
      c.includes('BRAC') ? `{"offer":true,"title":"BRAC cards","details":"${/\d+%/.exec(c)![0]} off with BRAC Bank cards","startsOn":null,"endsOn":null}`
      : c.includes('Surprise') ? '{"offer":true,"title":"Combo","details":"Combo for ৳999","startsOn":null,"endsOn":null}'
      : c.includes('Ramadan') ? '{"offer":true,"title":"Ramadan","details":"25% off","startsOn":null,"endsOn":null}'
      : '{"offer":false}';
    const res = await offers.checkNow(branchId);
    const learned = () => prisma.chatOffer.findMany({ where: { branchId, source: 'FACEBOOK' }, orderBy: { title: 'asc' } });
    expect(res.checkError).toBeNull();
    // The auto-poster's own post is skipped, the 20-day-old one without an end date is over.
    expect((await learned()).map((o) => [o.title, o.needsReview, o.endAssumed])).toEqual([['BRAC cards', false, true], ['Combo', true, true]]);
    expect((await offers.current(branchId)).map((o) => o.title)).toEqual(['BRAC cards']);

    // Nothing new: no AI requests.
    seen.length = 0;
    await offers.checkNow(branchId);
    expect(seen).toHaveLength(0);

    // A shared offer post is answered as that offer.
    await send('u8', '14', { attachments: [{ type: 'post', payload: { id: `${runId}a`, title: 'EATRO', url: 'https://facebook.com/x' } }] });
    expect(chatCalls()[0].request.messages.at(-1)!.content).toContain('about this offer: "BRAC cards"');

    // Staff approve one; the other is edited on Facebook.
    const combo = (await learned())[1];
    await offers.update(branchId, combo.id, { approve: true }, user);
    list = [{ ...list[0], caption: '30% off with BRAC Bank cards' }, { ...list[1], caption: 'Surprise again' }, list[2], list[3], list[4]];
    await offers.checkNow(branchId);
    expect((await learned()).map((o) => [o.details, o.needsReview])).toEqual([['30% off with BRAC Bank cards', false], ['Combo for ৳999', false]]);

    // The BRAC post is deleted from the Page.
    list = list.slice(1);
    await offers.checkNow(branchId);
    expect((await offers.current(branchId)).map((o) => o.title)).toEqual(['Combo']);
  });

  it('says so when Facebook refuses or the AI cannot read a post', async () => {
    meta.recentPosts.mockRejectedValueOnce(new Error('token expired'));
    expect((await offers.checkNow(branchId)).checkError).toBe('Facebook: token expired');
    meta.recentPosts.mockResolvedValueOnce([{ id: `${PAGE}_${runId}z`, caption: 'Flat 10% off', permalink: null, imageUrl: null, createdAt: new Date() }]);
    postReader = () => 'not json';
    expect((await offers.checkNow(branchId)).checkError).toMatch(/1 post could not be read/);
  });
});
