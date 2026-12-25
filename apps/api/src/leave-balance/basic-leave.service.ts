import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { addMonths, daysBetween, firstMonth, isoDay, LeaveRow, monthEnd, monthStart, planMonth, planOf, savedDays } from './basic-leave';

const WORKED = ['PRESENT', 'LATE', 'HALF_DAY'];

/** Today's calendar day at the branch, as UTC midnight. */
export function branchToday(timezone: string): Date {
  return new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())}T00:00:00.000Z`);
}

/**
 * Turns absences into paid leave by the staff member's leave rule, so no
 * one has to go through the attendance at the end of the month. Safe to run
 * any number of times. Days inside an approved or paid payroll are never
 * changed.
 */
@Injectable()
export class BasicLeaveService {
  constructor(private readonly prisma: PrismaService) {}

  /** Applies the rule to whole months from `from` (default: when the rule starts) to `to`. Returns the days changed. */
  async apply(scope: { branchId?: string; staffIds?: string[]; from?: Date; to?: Date }): Promise<number> {
    const staff = await this.prisma.staff.findMany({
      where: { deletedAt: null, leaveRuleId: { not: null }, ...(scope.branchId ? { branchId: scope.branchId } : {}), ...(scope.staffIds ? { id: { in: scope.staffIds } } : {}) },
      select: { id: true, branchId: true, tipsoiPersonId: true, leaveRule: true },
    });
    const device = new Map<string, boolean>();
    let changed = 0;
    for (const s of staff) {
      const plan = planOf(s.leaveRule);
      if (!plan) continue;
      const asked = scope.from ? monthStart(scope.from) : plan.basicFrom;
      const from = asked > plan.basicFrom ? asked : plan.basicFrom;
      const to = scope.to ? monthEnd(scope.to) : undefined;
      if (to && to < from) continue;
      if (!device.has(s.branchId)) {
        const bs = await this.prisma.branchSetting.findUnique({ where: { branchId: s.branchId }, select: { tipsoiEnabled: true } });
        device.set(s.branchId, !!bs?.tipsoiEnabled);
      }
      // With a device, an absence set by hand is the admin overruling it, so
      // it stays. Without one, every absence is set by hand.
      const byDevice = device.get(s.branchId)! && !!s.tipsoiPersonId;
      const range = { gte: from, ...(to ? { lte: to } : {}) };
      const [leaves, payrolls] = await Promise.all([
        this.prisma.leaveApplication.findMany({ where: { staffId: s.id, status: 'APPROVED', type: { in: ['SAVED', 'UNPAID'] }, endDate: { gte: from } }, select: { type: true, startDate: true, endDate: true } }),
        this.prisma.payroll.findMany({ where: { staffId: s.id, status: { in: ['APPROVED', 'PAID'] }, periodEnd: { gte: from } }, select: { periodStart: true, periodEnd: true } }),
      ]);
      const locked = (d: Date) => payrolls.some((p) => p.periodStart <= d && d <= p.periodEnd);
      const datesOf = (type: string) => new Set(leaves.filter((l) => l.type === type).flatMap((l) => daysBetween(l.startDate, l.endDate)).map(isoDay));
      const saved = datesOf('SAVED');
      const unpaid = datesOf('UNPAID');

      let rows: LeaveRow[] = await this.rows(s.id, range);
      const have = new Set(rows.map((r) => isoDay(r.date)));
      const missing = [...saved].map((d) => new Date(`${d}T00:00:00.000Z`)).filter((d) => d >= from && (!to || d <= to) && !have.has(isoDay(d)) && !locked(d));
      if (missing.length > 0) {
        // Shows the leave in the sheet ahead of time; a clock-in that day still replaces it.
        const made = await this.prisma.attendance.createMany({
          data: missing.map((date) => ({ branchId: s.branchId, staffId: s.id, date, status: 'PAID_LEAVE' as const, autoLeave: 'SAVED' as const })),
          skipDuplicates: true,
        });
        changed += made.count;
        rows = await this.rows(s.id, range);
      }

      const months = new Map<string, LeaveRow[]>();
      for (const r of rows) {
        const key = isoDay(r.date).slice(0, 7);
        months.set(key, [...(months.get(key) ?? []), r]);
      }
      const isFixed = (r: LeaveRow) => locked(r.date) || (byDevice && r.manualOverride && r.autoLeave === null && !saved.has(isoDay(r.date)));
      for (const month of months.values()) {
        for (const c of planMonth(month, plan.basicPerMonth, saved, unpaid, isFixed)) {
          const was = month.find((r) => r.id === c.id)!;
          // Only when nobody changed the day in the meantime.
          const res = await this.prisma.attendance.updateMany({ where: { id: c.id, status: was.status as never, autoLeave: was.autoLeave, manualOverride: was.manualOverride }, data: { status: c.status, autoLeave: c.autoLeave } });
          changed += res.count;
        }
      }
    }
    return changed;
  }

  private rows(staffId: string, date: { gte: Date; lte?: Date }) {
    return this.prisma.attendance.findMany({ where: { staffId, date }, select: { id: true, date: true, status: true, autoLeave: true, manualOverride: true } });
  }

  /** Approved saved-leave days, less the ones the person worked after all. */
  private async savedUsed(staffId: string): Promise<number> {
    const leaves = await this.prisma.leaveApplication.findMany({ where: { staffId, status: 'APPROVED', type: 'SAVED' }, select: { startDate: true, endDate: true } });
    const days = new Map(leaves.flatMap((l) => daysBetween(l.startDate, l.endDate)).map((d) => [isoDay(d), d]));
    if (days.size === 0) return 0;
    const worked = await this.prisma.attendance.count({ where: { staffId, date: { in: [...days.values()] }, status: { in: WORKED as never } } });
    return days.size - worked;
  }

  /** Refuses saved leave the person does not have on its first day. */
  async assertSavedLeave(branchId: string, staffId: string, start: Date, end: Date): Promise<void> {
    const staff = await this.prisma.staff.findFirst({ where: { id: staffId, branchId }, select: { name: true, hireDate: true, leaveRule: true } });
    const plan = planOf(staff?.leaveRule);
    if (!staff || !plan || plan.savedPerMonth <= 0) throw new BadRequestException('Saved leave is not switched on in this staff member\'s leave rule');
    const overlap = await this.prisma.leaveApplication.count({ where: { staffId, status: 'APPROVED', type: 'SAVED', startDate: { lte: end }, endDate: { gte: start } } });
    if (overlap > 0) throw new BadRequestException(`${staff.name} already has saved leave approved on some of these days`);
    const paidOut = await this.prisma.payroll.count({ where: { staffId, status: { in: ['APPROVED', 'PAID'] }, periodStart: { lte: end }, periodEnd: { gte: start } } });
    if (paidOut > 0) throw new BadRequestException(`The salary for some of these days is already approved, so saved leave can't change it`);
    const has = savedDays(plan, staff.hireDate, start);
    const free = has.unlocked - (await this.savedUsed(staffId));
    const asked = daysBetween(start, end).length;
    if (asked > free) {
      throw new BadRequestException(`${staff.name} can use ${Math.max(0, free)} saved day(s) on ${isoDay(start)}, but ${asked} were asked for. The next saved days unlock on ${isoDay(has.nextUnlockOn)}.`);
    }
  }

  /**
   * Monthly paid days not taken in a salary period, paid as overtime. They
   * do not carry forward. Only whole months count: nothing for a month that
   * is not over, that the period cuts, or that the person joined in. An
   * absence that stayed unpaid was a day off too, so it uses up a day.
   */
  async unusedDays(staffId: string, from: Date, to: Date): Promise<{ days: number; note: string | null }> {
    const staff = await this.prisma.staff.findUnique({ where: { id: staffId }, select: { hireDate: true, leaveRule: true, branch: { select: { timezone: true } } } });
    const plan = planOf(staff?.leaveRule);
    if (!staff || !plan || plan.basicPerMonth <= 0) return { days: 0, note: null };
    const today = branchToday(staff.branch.timezone || 'Asia/Dhaka');
    const starts = firstMonth(plan, staff.hireDate);
    let days = 0;
    const skipped: string[] = [];
    for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) {
      if (m < plan.basicFrom) continue;
      const end = monthEnd(m);
      const skip = (why: string) => skipped.push(`${isoDay(m).slice(0, 7)} ${why}`);
      if (m < starts) { skip('joined during the month'); continue; }
      if (from > m || to < end) { skip('the period is not the whole month'); continue; }
      if (today < end) { skip('the month is not over'); continue; }
      const rows = await this.prisma.attendance.findMany({ where: { staffId, date: { gte: m, lte: end } }, select: { status: true, autoLeave: true } });
      if (rows.length === 0) { skip('no attendance'); continue; }
      const off = rows.filter((r) => r.status === 'ABSENT' || (r.status === 'PAID_LEAVE' && r.autoLeave !== 'SAVED')).length;
      days += Math.max(0, plan.basicPerMonth - off);
    }
    const note = [days > 0 ? `Unused leave: ${days}d paid as overtime` : null, skipped.length > 0 ? `No unused-leave overtime for ${skipped.join(', ')}` : null].filter(Boolean).join('. ');
    return { days, note: note || null };
  }

  /** Per staff: paid days used in a month, and saved days today. */
  async overview(branchId: string, month?: string) {
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: branchId }, select: { timezone: true } });
    const today = branchToday(branch.timezone || 'Asia/Dhaka');
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('month must be YYYY-MM');
    const from = month ? new Date(`${month}-01T00:00:00.000Z`) : monthStart(today);
    const staff = await this.prisma.staff.findMany({
      where: { branchId, deletedAt: null, isActive: true, leaveRuleId: { not: null } },
      select: { id: true, name: true, hireDate: true, leaveRule: true },
      orderBy: { name: 'asc' },
    });
    const out = [];
    for (const s of staff) {
      const plan = planOf(s.leaveRule);
      if (!plan) continue;
      const used = await this.prisma.attendance.count({ where: { staffId: s.id, date: { gte: from, lte: monthEnd(from) }, status: 'PAID_LEAVE', OR: [{ autoLeave: null }, { autoLeave: 'BASIC' }] } });
      const has = savedDays(plan, s.hireDate, today);
      out.push({
        staffId: s.id,
        name: s.name,
        basicPerMonth: plan.basicPerMonth,
        basicUsed: used,
        savedAvailable: Math.max(0, has.unlocked - (await this.savedUsed(s.id))),
        savedWaiting: has.waiting,
        nextUnlockOn: plan.savedPerMonth > 0 ? isoDay(has.nextUnlockOn) : null,
      });
    }
    return out;
  }
}
