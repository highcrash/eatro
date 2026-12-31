import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { addMonths } from './basic-leave';
import { BasicLeaveService } from './basic-leave.service';

@Injectable()
export class LeaveAccrualScheduler {
  private readonly logger = new Logger(LeaveAccrualScheduler.name);

  constructor(private readonly basicLeave: BasicLeaveService) {}

  /**
   * Absences to paid leave, this month and last. The device sync already
   * does this every hour; this covers branches without a device and staff
   * who were just given a rule.
   */
  @Cron('30 3 * * *')
  async runBasicLeave() {
    try {
      const changed = await this.basicLeave.apply({ from: addMonths(new Date(), -1) });
      if (changed > 0) this.logger.log(`Automatic paid leave changed ${changed} day(s)`);
    } catch (err) {
      this.logger.error(`Automatic paid leave failed: ${(err as Error).message}`);
    }
  }
}
