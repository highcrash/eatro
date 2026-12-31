import { Module } from '@nestjs/common';

import { ActivityLogModule } from '../activity-log/activity-log.module';
import { CustomerModule } from '../customer/customer.module';
import { MarketingModule } from '../marketing/marketing.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PublicModule } from '../public/public.module';
import { ReservationModule } from '../reservation/reservation.module';
import { SmsModule } from '../sms/sms.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { WsGatewayModule } from '../ws-gateway/ws-gateway.module';
import { AiAdminService } from './ai/ai-admin.service';
import { AiRouterService } from './ai/ai-router.service';
import { AnthropicProvider } from './ai/anthropic.provider';
import { OpenAiCompatibleProvider } from './ai/openai-compatible.provider';
import { ChatbotAdminService } from './chatbot-admin.service';
import { AiAdminController, ChatbotAdminController, ChatbotPublicController, ChatStaffController, ConnectCallbackController, ConnectController, MetaWebhookController, SocialAdminController, WhatsAppWebhookController } from './chatbot.controller';
import { WhatsAppWebhookService } from './meta/whatsapp-webhook.service';
import { CommentService } from './comment.service';
import { ComplaintService } from './complaint.service';
import { ConnectService } from './meta/connect.service';
import { MetaAccountService } from './meta/meta-account.service';
import { MetaWebhookService } from './meta/meta-webhook.service';
import { MetaClient } from './meta/meta.client';
import { PostContextService } from './post-context.service';
import { ChatFilesService, ChatFileStore } from './chat-files.service';
import { OfferService } from './offer.service';
import { ChatbotScheduler } from './chatbot.scheduler';
import { ChatbotService } from './chatbot.service';
import { MenuContextService } from './menu-context';
import { PushService, WebPushSender } from './push/push.service';
import { ChatVerificationService } from './verification.service';

@Module({
  imports: [PrismaModule, PublicModule, ReservationModule, CustomerModule, WsGatewayModule, ActivityLogModule, SmsModule, WhatsAppModule, MarketingModule],
  controllers: [ChatbotPublicController, ChatbotAdminController, AiAdminController, MetaWebhookController, WhatsAppWebhookController, ConnectCallbackController, ConnectController, SocialAdminController, ChatStaffController],
  providers: [
    OpenAiCompatibleProvider,
    AnthropicProvider,
    AiRouterService,
    AiAdminService,
    MenuContextService,
    ChatbotService,
    ChatbotAdminService,
    ChatbotScheduler,
    MetaClient,
    MetaAccountService,
    PostContextService,
    ComplaintService,
    CommentService,
    MetaWebhookService,
    ConnectService,
    WhatsAppWebhookService,
    WebPushSender,
    PushService,
    ChatVerificationService,
    ChatFileStore,
    ChatFilesService,
    OfferService,
  ],
  exports: [ChatbotService],
})
export class ChatbotModule {}
