import { Module } from '@nestjs/common';
import { TipsoiClient } from './tipsoi.client';
import { TipsoiSyncService } from './tipsoi.sync.service';
import { TipsoiScheduler } from './tipsoi.scheduler';
import { LeaveBalanceModule } from '../leave-balance/leave-balance.module';
import { TipsoiController } from './tipsoi.controller';

@Module({
  imports: [LeaveBalanceModule],
  controllers: [TipsoiController],
  providers: [TipsoiClient, TipsoiSyncService, TipsoiScheduler],
  exports: [TipsoiSyncService],
})
export class TipsoiModule {}
