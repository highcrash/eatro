import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import type { LeaveType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { monthStart } from '../leave-balance/basic-leave';
import { BasicLeaveService } from '../leave-balance/basic-leave.service';
import type { JwtPayload } from '@restora/types';

interface EntryInput {
  leaveType: LeaveType;
  accrualPerMonth?: number;
  annualGrant?: number;
  balanceCap?: number | null;
}

interface UpsertInput {
  name: string;
  notes?: string | null;
  /** Automatic paid leave; left out = unchanged. */
  basicPerMonth?: number;
  savedPerMonth?: number;
  savedUnlockMonths?: number;
  /** "YYYY-MM" */
  basicFrom?: string | null;
  entries: EntryInput[];
}

@Injectable()
export class LeaveRuleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    private readonly basicLeave: BasicLeaveService,
  ) {}

  async findAll(branchId: string) {
    const rows = await this.prisma.leaveRule.findMany({
      where: { branchId, deletedAt: null },
      include: {
        entries: true,
        _count: { select: { staff: true } },
      },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      notes: r.notes,
      basicPerMonth: r.basicPerMonth,
      savedPerMonth: r.savedPerMonth,
      savedUnlockMonths: r.savedUnlockMonths,
      basicFrom: r.basicFrom ? r.basicFrom.toISOString().slice(0, 7) : null,
      entries: r.entries.map((e) => ({
        id: e.id,
        leaveType: e.leaveType,
        accrualPerMonth: e.accrualPerMonth.toNumber(),
        annualGrant: e.annualGrant,
        balanceCap: e.balanceCap,
      })),
      assignedStaffCount: r._count.staff,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async findOne(branchId: string, id: string) {
    const row = await this.prisma.leaveRule.findFirst({
      where: { id, branchId, deletedAt: null },
      include: {
        entries: true,
        staff: { select: { id: true, name: true } },
      },
    });
    if (!row) throw new NotFoundException('Leave rule not found');
    return {
      id: row.id,
      name: row.name,
      notes: row.notes,
      basicPerMonth: row.basicPerMonth,
      savedPerMonth: row.savedPerMonth,
      savedUnlockMonths: row.savedUnlockMonths,
      basicFrom: row.basicFrom ? row.basicFrom.toISOString().slice(0, 7) : null,
      entries: row.entries.map((e) => ({
        id: e.id,
        leaveType: e.leaveType,
        accrualPerMonth: e.accrualPerMonth.toNumber(),
        annualGrant: e.annualGrant,
        balanceCap: e.balanceCap,
      })),
      assignedStaff: row.staff,
    };
  }

  async create(branchId: string, actor: JwtPayload, dto: UpsertInput) {
    this.validate(dto);
    const created = await this.prisma.leaveRule.create({
      data: {
        branchId,
        name: dto.name,
        notes: dto.notes ?? null,
        ...this.planData(dto),
        entries: {
          create: dto.entries.map((e) => ({
            leaveType: e.leaveType,
            accrualPerMonth: e.accrualPerMonth ?? 0,
            annualGrant: e.annualGrant ?? 0,
            balanceCap: e.balanceCap ?? null,
          })),
        },
      },
      include: { entries: true },
    });
    void this.activityLog.log({
      branchId,
      actor,
      category: 'STAFF',
      action: 'CREATE',
      entityType: 'leave-rule',
      entityId: created.id,
      entityName: created.name,
      after: this.snapshot(created),
    });
    return created;
  }

  async update(branchId: string, id: string, actor: JwtPayload, dto: UpsertInput) {
    this.validate(dto);
    const existing = await this.prisma.leaveRule.findFirst({
      where: { id, branchId, deletedAt: null },
      include: { entries: true },
    });
    if (!existing) throw new NotFoundException('Leave rule not found');
    const before = this.snapshot(existing);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.leaveRuleEntry.deleteMany({ where: { ruleId: id } });
      return tx.leaveRule.update({
        where: { id },
        data: {
          name: dto.name,
          notes: dto.notes ?? null,
          ...this.planData(dto),
          entries: {
            create: dto.entries.map((e) => ({
              leaveType: e.leaveType,
              accrualPerMonth: e.accrualPerMonth ?? 0,
              annualGrant: e.annualGrant ?? 0,
              balanceCap: e.balanceCap ?? null,
            })),
          },
        },
        include: { entries: true },
      });
    });
    void this.activityLog.log({
      branchId,
      actor,
      category: 'STAFF',
      action: 'UPDATE',
      entityType: 'leave-rule',
      entityId: updated.id,
      entityName: updated.name,
      before,
      after: this.snapshot(updated),
    });
    const staff = await this.prisma.staff.findMany({ where: { branchId, leaveRuleId: id }, select: { id: true } });
    await this.basicLeave.apply({ branchId, staffIds: staff.map((s) => s.id) });
    return updated;
  }

  async remove(branchId: string, id: string, actor: JwtPayload) {
    const existing = await this.prisma.leaveRule.findFirst({
      where: { id, branchId, deletedAt: null },
      include: { _count: { select: { staff: true } } },
    });
    if (!existing) throw new NotFoundException('Leave rule not found');
    if (existing._count.staff > 0) {
      throw new BadRequestException(
        `Cannot delete — ${existing._count.staff} staff still assigned. Unassign first.`,
      );
    }
    await this.prisma.leaveRule.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    void this.activityLog.log({
      branchId,
      actor,
      category: 'STAFF',
      action: 'DELETE',
      entityType: 'leave-rule',
      entityId: id,
      entityName: existing.name,
      before: { id, name: existing.name },
    });
    return { ok: true };
  }

  async assign(branchId: string, ruleId: string, actor: JwtPayload, dto: { staffIds: string[] }) {
    const rule = await this.prisma.leaveRule.findFirst({
      where: { id: ruleId, branchId, deletedAt: null },
    });
    if (!rule) throw new NotFoundException('Leave rule not found');

    const ids = Array.from(new Set(dto.staffIds ?? []));
    if (ids.length > 0) {
      const found = await this.prisma.staff.count({
        where: { id: { in: ids }, branchId },
      });
      if (found !== ids.length) {
        throw new BadRequestException('One or more staff are not in this branch');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.staff.updateMany({
        where: {
          branchId,
          leaveRuleId: ruleId,
          ...(ids.length > 0 ? { id: { notIn: ids } } : {}),
        },
        data: { leaveRuleId: null },
      });
      if (ids.length > 0) {
        await tx.staff.updateMany({
          where: { id: { in: ids }, branchId },
          data: { leaveRuleId: ruleId },
        });
      }
    });

    void this.activityLog.log({
      branchId,
      actor,
      category: 'STAFF',
      action: 'UPDATE',
      entityType: 'leave-rule',
      entityId: ruleId,
      entityName: rule.name,
      summary: `Assigned to ${ids.length} staff`,
      after: { assignedStaffIds: ids },
    });
    if (ids.length > 0) await this.basicLeave.apply({ branchId, staffIds: ids });
    return { ok: true, assigned: ids.length };
  }

  private validate(dto: UpsertInput) {
    if (!dto.name || dto.name.trim().length === 0) {
      throw new BadRequestException('Name is required');
    }
    const whole = (v: number | undefined, min: number, max: number, label: string) => {
      if (v !== undefined && (!Number.isInteger(v) || v < min || v > max)) throw new BadRequestException(`${label} must be a whole number from ${min} to ${max}`);
    };
    whole(dto.basicPerMonth, 0, 31, 'Paid days per month');
    whole(dto.savedPerMonth, 0, 31, 'Saved days per month');
    // Saved days start over on 1 January, so a longer wait would never end.
    whole(dto.savedUnlockMonths, 1, 11, 'Months before saved days unlock');
    if (dto.basicFrom && !/^\d{4}-(0[1-9]|1[0-2])$/.test(dto.basicFrom)) throw new BadRequestException('Counts from must be a month (YYYY-MM)');
    const automatic = (dto.basicPerMonth ?? 0) > 0 || (dto.savedPerMonth ?? 0) > 0;
    if (automatic && !dto.basicFrom) throw new BadRequestException('Choose the month the automatic paid leave counts from');
    if (!Array.isArray(dto.entries) || (dto.entries.length === 0 && !automatic)) {
      throw new BadRequestException('At least one leave-type entry is required');
    }
    const seen = new Set<string>();
    for (const e of dto.entries) {
      if (!e.leaveType) {
        throw new BadRequestException('Entry leaveType is required');
      }
      if (e.leaveType === 'SAVED') throw new BadRequestException('Saved leave is set under automatic paid leave, not as an entry');
      if (seen.has(e.leaveType)) {
        throw new BadRequestException(`Duplicate entry for leave type ${e.leaveType}`);
      }
      seen.add(e.leaveType);
      const monthly = e.accrualPerMonth ?? 0;
      const annual = e.annualGrant ?? 0;
      if (monthly < 0) {
        throw new BadRequestException('accrualPerMonth must be ≥ 0');
      }
      if (annual < 0) {
        throw new BadRequestException('annualGrant must be ≥ 0');
      }
      if (monthly === 0 && annual === 0) {
        throw new BadRequestException(`Entry for ${e.leaveType} has zero accrual — set monthly or annual`);
      }
      if (e.balanceCap != null && e.balanceCap < 0) {
        throw new BadRequestException('balanceCap must be ≥ 0');
      }
    }
  }

  private planData(dto: UpsertInput) {
    return {
      ...(dto.basicPerMonth !== undefined ? { basicPerMonth: dto.basicPerMonth } : {}),
      ...(dto.savedPerMonth !== undefined ? { savedPerMonth: dto.savedPerMonth } : {}),
      ...(dto.savedUnlockMonths !== undefined ? { savedUnlockMonths: dto.savedUnlockMonths } : {}),
      ...(dto.basicFrom !== undefined ? { basicFrom: dto.basicFrom ? monthStart(new Date(`${dto.basicFrom}-01T00:00:00.000Z`)) : null } : {}),
    };
  }

  private snapshot(row: {
    id: string;
    name: string;
    notes: string | null;
    basicPerMonth: number;
    savedPerMonth: number;
    savedUnlockMonths: number;
    basicFrom: Date | null;
    entries: Array<{
      leaveType: string;
      accrualPerMonth: { toNumber(): number };
      annualGrant: number;
      balanceCap: number | null;
    }>;
  }) {
    return {
      id: row.id,
      name: row.name,
      notes: row.notes,
      basicPerMonth: row.basicPerMonth,
      savedPerMonth: row.savedPerMonth,
      savedUnlockMonths: row.savedUnlockMonths,
      basicFrom: row.basicFrom ? row.basicFrom.toISOString().slice(0, 7) : null,
      entries: row.entries.map((e) => ({
        leaveType: e.leaveType,
        accrualPerMonth: e.accrualPerMonth.toNumber(),
        annualGrant: e.annualGrant,
        balanceCap: e.balanceCap,
      })),
    };
  }
}
