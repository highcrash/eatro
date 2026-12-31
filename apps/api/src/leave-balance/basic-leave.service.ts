import { BadRequestException, Injectable } from '@nestjs/common';
import type { LeaveRuleEntry, LeaveType } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { addMonths, Covered, daysBetween, firstMonth, Grant, isoDay, leaveLeft, LeaveRow, monthEnd, monthStart, planMonth, planOf, savedDays, usesMonthlyDay, yearStart } from './basic-leave';

const WORKED = ['PRESENT', 'LATE', 'HALF_DAY'];

const grantOf = (e: LeaveRuleEntry): Grant => ({ annualGrant: e.annualGrant, accrualPerMonth: e.accrualPerMonth.toNumber(), balanceCap: e.balanceCap });

/** Today's calendar day at the branch, as UTC midnight. */
export function branchToday(timezone: string): Date {
  return new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())}T00:00:00.000Z`);
}

/**
 * Marks approved leave in the attendance, and turns other absences into
 * paid leave by the staff member's leave rule, so no one has to go through
 * the attendance at the end of the month. Safe to run
 * any number of times. Days inside an approved or paid payroll are never
 * changed.
 */
@Injectable()
export class BasicLeaveService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Whole months from `from` (default: when the rule starts) to `to`.
   * `approved` is a leave that was approved just now: that overrules an
   * absence an admin had set by hand on its days. Returns the days changed.
   */
  async apply(scope: { branchId?: string; staffIds?: string[]; from?: Date; to?: Date; approved?: { start: Date; end: Date } }): Promise<number> {
    const staff = await this.prisma.staff.findMany({
      where: { deletedAt: null, ...(scope.branchId ? { branchId: scope.branchId } : {}), ...(scope.staffIds ? { id: { in: scope.staffIds } } : {}) },
      select: { id: true, branchId: true, tipsoiPersonId: true, hireDate: true, leaveRule: true },
    });
    const device = new Map<string, boolean>();
    let changed = 0;
    for (const s of staff) {
      const plan = planOf(s.leaveRule);
      const from = scope.from ? monthStart(scope.from) : plan?.basicFrom;
      if (!from) continue;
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
        this.prisma.leaveApplication.findMany({ where: { staffId: s.id, status: 'APPROVED', endDate: { gte: from }, ...(to ? { startDate: { lte: to } } : {}) }, select: { type: true, startDate: true, endDate: true }, orderBy: { createdAt: 'asc' } }),
        this.prisma.payroll.findMany({ where: { staffId: s.id, status: { in: ['APPROVED', 'PAID'] }, periodEnd: { gte: from } }, select: { periodStart: true, periodEnd: true } }),
      ]);
      const locked = (d: Date) => payrolls.some((p) => p.periodStart <= d && d <= p.periodEnd);
      const covered = new Map<string, Covered>();
      const unpaid = new Set<string>();
      for (const l of leaves) {
        for (const d of daysBetween(l.startDate, l.endDate).map(isoDay)) {
          if (l.type === 'UNPAID') unpaid.add(d);
          else if (!covered.has(d)) covered.set(d, { status: l.type === 'SICK' ? 'SICK_LEAVE' : 'PAID_LEAVE', kind: l.type === 'SAVED' ? 'SAVED' : 'LEAVE' });
        }
      }

      let rows: LeaveRow[] = await this.rows(s.id, range);
      if (scope.approved) {
        const { start, end } = scope.approved;
        const own = rows.filter((r) => r.status === 'ABSENT' && r.manualOverride && r.date >= start && r.date <= end && !locked(r.date));
        if (own.length > 0) {
          await this.prisma.attendance.updateMany({ where: { id: { in: own.map((r) => r.id) } }, data: { manualOverride: false } });
          rows = await this.rows(s.id, range);
        }
      }
      const have = new Set(rows.map((r) => isoDay(r.date)));
      const missing = [...covered.keys()].map((d) => new Date(`${d}T00:00:00.000Z`)).filter((d) => d >= from && (!to || d <= to) && !have.has(isoDay(d)) && !locked(d));
      if (missing.length > 0) {
        // Shows the leave in the sheet ahead of time; a clock-in that day still replaces it.
        const made = await this.prisma.attendance.createMany({
          data: missing.map((date) => ({ branchId: s.branchId, staffId: s.id, date, status: covered.get(isoDay(date))!.status, autoLeave: covered.get(isoDay(date))!.kind })),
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
      const isFixed = (r: LeaveRow) => locked(r.date) || (byDevice && r.manualOverride && r.autoLeave === null && r.status === 'ABSENT');
      for (const [key, month] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
        const perMonth = plan && key >= isoDay(plan.basicFrom).slice(0, 7) ? plan.basicPerMonth : null;
        let savedFree = 0;
        if (plan && perMonth !== null && plan.savedPerMonth > 0) {
          const first = new Date(`${key}-01T00:00:00.000Z`);
          const used = new Set((await this.taken([s.id], first))(s.id, 'SAVED'));
          // This month's own automatic ones are handed out again below.
          for (const r of month) if (r.autoLeave === 'SAVED' && !covered.has(isoDay(r.date)) && !isFixed(r)) used.delete(isoDay(r.date));
          savedFree = savedDays(plan, s.hireDate, first).unlocked - used.size;
        }
        for (const c of planMonth(month, perMonth, covered, unpaid, isFixed, savedFree)) {
          const was = month.find((r) => r.id === c.id)!;
          // Only when nobody changed the day in the meantime.
          const res = await this.prisma.attendance.updateMany({ where: { id: c.id, status: was.status as never, autoLeave: was.autoLeave, manualOverride: was.manualOverride }, data: { status: c.status as never, autoLeave: c.autoLeave } });
          changed += res.count;
        }
      }
    }
    return changed;
  }

  private rows(staffId: string, date: { gte: Date; lte?: Date }) {
    return this.prisma.attendance.findMany({ where: { staffId, date }, select: { id: true, date: true, status: true, autoLeave: true, manualOverride: true } });
  }

  /** True when a salary for some of these days is already approved, so they can't change. */
  async salaryApproved(staffId: string, start: Date, end: Date): Promise<boolean> {
    return (await this.prisma.payroll.count({ where: { staffId, status: { in: ['APPROVED', 'PAID'] }, periodStart: { lte: end }, periodEnd: { gte: start } } })) > 0;
  }

  /**
   * The leave days used in the year of `asOf`: approved ones, less those the
   * person worked after all, and saved days used automatically.
   */
  private async taken(staffIds: string[], asOf: Date): Promise<(staffId: string, type: LeaveType) => ReadonlySet<string>> {
    const from = yearStart(asOf);
    const to = new Date(addMonths(from, 12).getTime() - 86_400_000);
    const [leaves, attendance] = await Promise.all([
      this.prisma.leaveApplication.findMany({ where: { staffId: { in: staffIds }, status: 'APPROVED', startDate: { lte: to }, endDate: { gte: from } }, select: { staffId: true, type: true, startDate: true, endDate: true } }),
      this.prisma.attendance.findMany({ where: { staffId: { in: staffIds }, date: { gte: from, lte: to }, OR: [{ status: { in: WORKED as never } }, { status: 'PAID_LEAVE', autoLeave: 'SAVED' }] }, select: { staffId: true, date: true, autoLeave: true } }),
    ]);
    const atWork = new Set(attendance.filter((a) => a.autoLeave !== 'SAVED').map((a) => `${a.staffId} ${isoDay(a.date)}`));
    const days = new Map<string, Set<string>>();
    for (const a of attendance) {
      if (a.autoLeave !== 'SAVED') continue;
      const key = `${a.staffId} SAVED`;
      days.set(key, (days.get(key) ?? new Set<string>()).add(isoDay(a.date)));
    }
    for (const l of leaves) {
      const key = `${l.staffId} ${l.type}`;
      const set = days.get(key) ?? new Set<string>();
      for (const d of daysBetween(l.startDate, l.endDate)) {
        if (d >= from && d <= to && !atWork.has(`${l.staffId} ${isoDay(d)}`)) set.add(isoDay(d));
      }
      days.set(key, set);
    }
    const none = new Set<string>();
    return (staffId, type) => days.get(`${staffId} ${type}`) ?? none;
  }

  /**
   * What a leave application does to the days left. `balance` is what is left
   * on its first day, null when the person's rule does not give this type.
   * `after` is the lowest it gets, each calendar year on its own.
   */
  async effectOf(staffId: string, type: LeaveType, start: Date, end: Date): Promise<{ name: string; hasRule: boolean; balance: number | null; after: number | null }> {
    const staff = await this.prisma.staff.findUniqueOrThrow({ where: { id: staffId }, select: { name: true, hireDate: true, leaveRule: { include: { entries: true } } } });
    const rule = staff.leaveRule?.deletedAt ? null : staff.leaveRule;
    const plan = planOf(rule);
    const entry = rule?.entries.find((e) => e.leaveType === type);
    let balance: number | null = null;
    let after: number | null = null;
    for (let from = start; from <= end; from = addMonths(yearStart(from), 12)) {
      const taken = (await this.taken([staffId], from))(staffId, type);
      const left = type === 'SAVED' ? (plan && plan.savedPerMonth > 0 ? savedDays(plan, staff.hireDate, from).unlocked - taken.size : null) : entry ? leaveLeft(grantOf(entry), staff.hireDate, from, taken.size) : null;
      if (left === null) break;
      if (from === start) balance = left;
      const days = daysBetween(from, end).filter((d) => d.getUTCFullYear() === from.getUTCFullYear() && !taken.has(isoDay(d))).length;
      after = Math.min(after ?? Infinity, left - days);
    }
    return { name: staff.name, hasRule: !!rule, balance, after };
  }

  /** Refuses saved leave the person does not have on its first day. */
  async assertSavedLeave(branchId: string, staffId: string, start: Date, end: Date): Promise<void> {
    const staff = await this.prisma.staff.findFirst({ where: { id: staffId, branchId }, select: { name: true, hireDate: true, leaveRule: true } });
    const plan = planOf(staff?.leaveRule);
    if (!staff || !plan || plan.savedPerMonth <= 0) throw new BadRequestException('Saved leave is not switched on in this staff member\'s leave rule');
    if (start.getUTCFullYear() !== end.getUTCFullYear()) throw new BadRequestException('Leave starts over on 1 January, so apply for the days before and after it separately');
    const overlap = await this.prisma.leaveApplication.count({ where: { staffId, status: 'APPROVED', type: 'SAVED', startDate: { lte: end }, endDate: { gte: start } } });
    if (overlap > 0) throw new BadRequestException(`${staff.name} already has saved leave approved on some of these days`);
    if (await this.salaryApproved(staffId, start, end)) throw new BadRequestException(`The salary for some of these days is already approved, so saved leave can't change it`);
    const has = savedDays(plan, staff.hireDate, start);
    const used = (await this.taken([staffId], start))(staffId, 'SAVED');
    const free = has.unlocked - used.size;
    // A day already paid from the saved ones does not cost a second one.
    const asked = daysBetween(start, end).filter((d) => !used.has(isoDay(d))).length;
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
      const off = rows.filter((r) => r.status === 'ABSENT' || usesMonthlyDay(r)).length;
      days += Math.max(0, plan.basicPerMonth - off);
    }
    const note = [days > 0 ? `Unused leave: ${days}d paid as overtime` : null, skipped.length > 0 ? `No unused-leave overtime for ${skipped.join(', ')}` : null].filter(Boolean).join('. ');
    return { days, note: note || null };
  }

  /** Every active staff member: monthly paid days used, saved days today, and what is left of each other leave type. */
  async overview(branchId: string, month?: string) {
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: branchId }, select: { timezone: true } });
    const today = branchToday(branch.timezone || 'Asia/Dhaka');
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('month must be YYYY-MM');
    const from = month ? new Date(`${month}-01T00:00:00.000Z`) : monthStart(today);
    const staff = await this.prisma.staff.findMany({
      where: { branchId, deletedAt: null, isActive: true },
      select: { id: true, name: true, hireDate: true, leaveRule: { include: { entries: true } } },
      orderBy: { name: 'asc' },
    });
    const taken = await this.taken(staff.map((s) => s.id), today);
    const out = [];
    for (const s of staff) {
      const plan = planOf(s.leaveRule);
      const left = (type: LeaveType) => {
        const entry = s.leaveRule?.deletedAt ? undefined : s.leaveRule?.entries.find((e) => e.leaveType === type);
        return entry ? leaveLeft(grantOf(entry), s.hireDate, today, taken(s.id, type).size) : null;
      };
      const balances = { annualLeft: left('ANNUAL'), sickLeft: left('SICK'), casualLeft: left('CASUAL') };
      if (!plan) {
        out.push({ staffId: s.id, name: s.name, basicPerMonth: null, basicUsed: 0, savedAvailable: 0, savedWaiting: 0, nextUnlockOn: null, ...balances });
        continue;
      }
      const used = await this.prisma.attendance.count({ where: { staffId: s.id, date: { gte: from, lte: monthEnd(from) }, status: 'PAID_LEAVE', OR: [{ autoLeave: null }, { autoLeave: 'BASIC' }] } });
      const has = savedDays(plan, s.hireDate, today);
      out.push({
        staffId: s.id,
        name: s.name,
        basicPerMonth: plan.basicPerMonth,
        basicUsed: used,
        savedAvailable: Math.max(0, has.unlocked - taken(s.id, 'SAVED').size),
        savedWaiting: has.waiting,
        nextUnlockOn: plan.savedPerMonth > 0 ? isoDay(has.nextUnlockOn) : null,
        ...balances,
      });
    }
    return out;
  }
}
