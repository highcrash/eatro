import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { BasicLeaveService } from './basic-leave.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '@restora/types';

@Controller('leave-balances')
@UseGuards(JwtAuthGuard, RolesGuard)
export class LeaveBalanceController {
  constructor(private readonly basicLeave: BasicLeaveService) {}

  /** Per staff: automatic paid leave used in a month (YYYY-MM), saved days today, and other leave left. */
  @Get('basic')
  @Roles('OWNER', 'MANAGER', 'ADVISOR')
  basic(@CurrentUser() user: JwtPayload, @Query('month') month?: string) {
    return this.basicLeave.overview(user.branchId, month);
  }
}
