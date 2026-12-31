import { Module } from '@nestjs/common';
import { LeaveBalanceController } from './leave-balance.controller';
import { BasicLeaveService } from './basic-leave.service';
import { LeaveAccrualScheduler } from './leave-accrual.scheduler';

@Module({
  controllers: [LeaveBalanceController],
  providers: [BasicLeaveService, LeaveAccrualScheduler],
  exports: [BasicLeaveService],
})
export class LeaveBalanceModule {}
