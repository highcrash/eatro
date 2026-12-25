import { Module } from '@nestjs/common';
import { LeaveRuleService } from './leave-rule.service';
import { LeaveRuleController } from './leave-rule.controller';
import { LeaveBalanceModule } from '../leave-balance/leave-balance.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';

@Module({
  imports: [ActivityLogModule, LeaveBalanceModule],
  controllers: [LeaveRuleController],
  providers: [LeaveRuleService],
  exports: [LeaveRuleService],
})
export class LeaveRuleModule {}
