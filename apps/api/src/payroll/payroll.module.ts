import { Module } from '@nestjs/common';
import { PayrollService } from './payroll.service';
import { PayrollController } from './payroll.controller';
import { LeaveBalanceModule } from '../leave-balance/leave-balance.module';
import { AccountModule } from '../account/account.module';

@Module({
  imports: [AccountModule, LeaveBalanceModule],
  controllers: [PayrollController],
  providers: [PayrollService],
  exports: [PayrollService],
})
export class PayrollModule {}
