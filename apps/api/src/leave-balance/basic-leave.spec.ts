import { ActivityLogService } from '../activity-log/activity-log.service';
import { AttendanceService } from '../attendance/attendance.service';
import { createTestBranch } from '../chatbot/test-branch';
import { LeaveRuleService } from '../leave-rule/leave-rule.service';
import { LeaveService } from '../leave/leave.service';
import { PayrollService } from '../payroll/payroll.service';
import { PrismaService } from '../prisma/prisma.service';
import { TipsoiSyncService } from '../tipsoi/tipsoi.sync.service';
import { addMonths, BasicPlan, Covered, daysBetween, isoDay, leaveLeft, LeaveRow, monthEnd, planMonth, savedDays } from './basic-leave';
import { BasicLeaveService, branchToday } from './basic-leave.service';

jest.setTimeout(60_000);
// A fixed today: leave starts over on 1 January, so the results depend on it. Only the clock is faked.
jest.useFakeTimers({ now: new Date('2026-12-10T06:00:00.000Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('basic leave rules', () => {
  const plan: BasicPlan = { basicPerMonth: 3, savedPerMonth: 1, savedUnlockMonths: 4, basicFrom: day('2026-01-01') };
  const row = (n: number, over: Partial<LeaveRow> = {}): LeaveRow => ({ id: `d${n}`, date: new Date(Date.UTC(2026, 0, n)), status: 'ABSENT', autoLeave: null, manualOverride: false, ...over });
  const run = (rows: LeaveRow[], saved: string[] = [], unpaid: string[] = [], fixed: (r: LeaveRow) => boolean = () => false) => {
    const covered = new Map(saved.map((d): [string, Covered] => [d, { status: 'PAID_LEAVE', kind: 'SAVED' }]));
    const changes = planMonth(rows, 3, covered, new Set(unpaid), fixed);
    return rows.map((r) => ({ ...r, ...(changes.find((c) => c.id === r.id) ?? {}) }));
  };
  const paid = (rows: LeaveRow[]) => rows.filter((r) => r.status === 'PAID_LEAVE').map((r) => r.id);

  it('January to April: 4 saved days unlock together on 1 May', () => {
    const old = day('2025-06-01');
    expect(savedDays(plan, old, day('2026-01-31'))).toMatchObject({ unlocked: 0, waiting: 0 });
    expect(savedDays(plan, old, day('2026-04-30'))).toMatchObject({ unlocked: 0, waiting: 3 });
    expect(savedDays(plan, old, day('2026-05-01'))).toMatchObject({ unlocked: 4, waiting: 0, nextUnlockOn: day('2026-09-01') });
    // Not taken: they stay, and the next four are added.
    expect(savedDays(plan, old, day('2026-08-31'))).toMatchObject({ unlocked: 4, waiting: 3 });
    expect(savedDays(plan, old, day('2026-09-01')).unlocked).toBe(8);
    // Joined mid-February: counts from March.
    expect(savedDays(plan, day('2026-02-10'), day('2026-06-30')).unlocked).toBe(0);
    expect(savedDays(plan, day('2026-02-10'), day('2026-07-01')).unlocked).toBe(4);
  });

  it('3 month unlock, starting over on 1 January', () => {
    const p = { ...plan, savedUnlockMonths: 3, basicFrom: day('2026-05-01') };
    const old = day('2025-06-01');
    expect(savedDays(p, old, day('2026-12-31'))).toMatchObject({ unlocked: 6, waiting: 1, nextUnlockOn: day('2027-04-01') });
    expect(savedDays(p, old, day('2027-01-01'))).toMatchObject({ unlocked: 0, waiting: 0, nextUnlockOn: day('2027-04-01') });
    expect(savedDays(p, old, day('2027-03-31'))).toMatchObject({ unlocked: 0, waiting: 2 });
    expect(savedDays(p, old, day('2027-04-01'))).toMatchObject({ unlocked: 3, waiting: 0, nextUnlockOn: day('2027-07-01') });
    expect(savedDays(p, old, day('2027-10-01'))).toMatchObject({ unlocked: 9, nextUnlockOn: day('2028-04-01') });
  });

  it('yearly and monthly leave start over on 1 January', () => {
    const old = day('2025-06-01');
    const sick = { annualGrant: 6, accrualPerMonth: 0, balanceCap: null };
    expect(leaveLeft(sick, old, day('2026-12-31'), 5)).toBe(1);
    expect(leaveLeft(sick, old, day('2027-01-01'), 0)).toBe(6);
    expect(leaveLeft(sick, day('2027-08-20'), day('2027-09-01'), 0)).toBe(6); // the full 6 for someone new
    const casual = { annualGrant: 0, accrualPerMonth: 4, balanceCap: null };
    expect(leaveLeft(casual, old, day('2026-12-31'), 0)).toBe(48);
    expect(leaveLeft(casual, old, day('2027-01-01'), 0)).toBe(4);
    expect(leaveLeft(casual, day('2027-08-20'), day('2027-09-01'), 1)).toBe(7);
    expect(leaveLeft({ ...casual, balanceCap: 10 }, old, day('2027-12-01'), 2)).toBe(10);
  });

  it('pays the first 3 absences, keeps the 4th, and changes nothing the second time', () => {
    const rows = run([row(20), row(2), row(9), row(5), row(6, { status: 'PRESENT' })]);
    expect(paid(rows).sort()).toEqual(['d2', 'd5', 'd9']);
    expect(rows.find((r) => r.id === 'd20')!.status).toBe('ABSENT');
    expect(planMonth(rows, 3, new Map(), new Set(), () => false)).toEqual([]);
  });

  it('counts paid leave set by hand, and never takes a paid day back for an extra one', () => {
    expect(paid(run([row(1, { status: 'PAID_LEAVE', manualOverride: true }), row(2, { status: 'PAID_LEAVE', manualOverride: true }), row(3), row(4)]))).toEqual(['d1', 'd2', 'd3']);
    const auto = [1, 2, 3].map((n) => row(n, { status: 'PAID_LEAVE', autoLeave: 'BASIC' }));
    expect(paid(run([...auto, row(4, { status: 'PAID_LEAVE', manualOverride: true }), row(5)]))).toEqual(['d1', 'd2', 'd3', 'd4']);
  });

  it('pays absences beyond the monthly 3 from the unlocked saved days', () => {
    const again = (rows: LeaveRow[], free: number) => {
      const c = planMonth(rows, 3, new Map(), new Set(), () => false, free);
      return rows.map((r) => ({ ...r, ...(c.find((x) => x.id === r.id) ?? {}) }));
    };
    const show = (rows: LeaveRow[]) => rows.map((r) => r.autoLeave ?? r.status);
    const rows = again([1, 2, 3, 4, 5, 6].map((n) => row(n)), 2);
    expect(show(rows)).toEqual(['BASIC', 'BASIC', 'BASIC', 'SAVED', 'SAVED', 'ABSENT']);
    expect(planMonth(rows, 3, new Map(), new Set(), () => false, 2)).toEqual([]);
    // They worked the 1st after all: a monthly day is free again, so one saved day is too.
    expect(show(again(rows.map((r) => (r.id === 'd1' ? { ...r, status: 'PRESENT', autoLeave: null } : r)), 2))).toEqual(['PRESENT', 'BASIC', 'BASIC', 'BASIC', 'SAVED', 'SAVED']);
    expect(show(again(rows, 0))).toEqual(['BASIC', 'BASIC', 'BASIC', 'ABSENT', 'ABSENT', 'ABSENT']);
  });

  it('saved leave does not use the 3 monthly days; approved unpaid leave stays absent; fixed days are left alone', () => {
    const rows = run([1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n)), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']);
    expect(paid(rows)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']);
    expect(rows.slice(0, 4).every((r) => r.autoLeave === 'SAVED')).toBe(true);
    expect(paid(run([row(1), row(2)], [], ['2026-01-01']))).toEqual(['d2']);
    expect(paid(run([row(1), row(2)], [], [], (r) => r.id === 'd1'))).toEqual(['d2']);
  });
});

describe('basic leave with the device, leave applications and salary', () => {
  const prisma = new PrismaService();
  const log = new ActivityLogService(prisma as never);
  const basic = new BasicLeaveService(prisma);
  let logs: { uid: string; person_identifier: string; logged_time: string }[] = [];
  const sync = new TipsoiSyncService(prisma, { fetchLogs: async () => logs } as never, basic);
  const rules = new LeaveRuleService(prisma, log, basic);
  const attendance = new AttendanceService(prisma, sync, log, basic);
  const leave = new LeaveService(prisma, basic);
  const payroll = new PayrollService(prisma, {} as never, basic);

  const today = branchToday('Asia/Dhaka');
  const month = addMonths(today, -1); // a whole month in the past
  const at = (n: number) => isoDay(new Date(month.getTime() + (n - 1) * 86_400_000));
  let branchId: string;
  let staffId: string;
  let user: never;
  const statuses = async (id = staffId) => new Map((await prisma.attendance.findMany({ where: { staffId: id } })).map((r) => [isoDay(r.date), r]));
  const paidIn = async () => [...(await statuses())].filter(([d, r]) => d.startsWith(at(1).slice(0, 7)) && r.status === 'PAID_LEAVE').map(([d]) => d).sort();
  const makeStaff = (name: string, tipsoiPersonId: string | null) =>
    prisma.staff.create({ data: { branchId, name, email: `${name}-${branchId}@test.local`, passwordHash: 'x', role: 'WAITER', hireDate: day('2020-01-01'), monthlySalary: 30_000, tipsoiPersonId } });

  beforeAll(async () => {
    branchId = await createTestBranch(prisma, `leave ${Math.random()}`);
    await prisma.branchSetting.create({ data: { branchId, tipsoiEnabled: true, tipsoiApiToken: 'test' } });
    staffId = (await makeStaff('rahim', 'p1')).id;
    user = { sub: staffId, role: 'OWNER', branchId, email: 'x' } as never;
  });

  afterAll(async () => {
    const ids = { branchId };
    await new Promise((r) => setTimeout(r, 300)); // activity log writes are not awaited
    await prisma.payroll.deleteMany({ where: ids });
    await prisma.attendance.deleteMany({ where: ids });
    await prisma.leaveApplication.deleteMany({ where: ids });
    await prisma.activityLog.deleteMany({ where: ids });
    await prisma.staff.deleteMany({ where: ids });
    await prisma.leaveRule.deleteMany({ where: ids });
    await prisma.salaryStructure.deleteMany({ where: ids });
    await prisma.branchSetting.deleteMany({ where: ids });
    await prisma.branch.delete({ where: { id: branchId } });
    await prisma.$disconnect();
  });

  it('turns absences the device reports into PL, 3 a month, with no one clicking', async () => {
    // Worked every day of the month except the 5th, 10th, 15th, 20th and 25th.
    logs = daysBetween(month, monthEnd(month)).filter((d) => ![5, 10, 15, 20, 25].includes(d.getUTCDate())).map((d) => ({ uid: isoDay(d), person_identifier: 'p1', logged_time: `${isoDay(d)} 10:00:00` }));
    await sync.syncRange(branchId, month, monthEnd(month));
    expect(await paidIn()).toEqual([]); // no rule yet

    const rule = await rules.create(branchId, user, { name: 'Standard', entries: [], basicPerMonth: 3, savedPerMonth: 0, savedUnlockMonths: 4, basicFrom: isoDay(addMonths(month, -4)).slice(0, 7) });
    await rules.assign(branchId, rule.id, user, { staffIds: [staffId] });
    expect(await paidIn()).toEqual([at(5), at(10), at(15)]);

    await sync.syncRange(branchId, month, monthEnd(month));
    expect(await paidIn()).toEqual([at(5), at(10), at(15)]);
  });

  it('a late clock-in or an admin decision frees the day for the next absence', async () => {
    logs.push({ uid: 'late', person_identifier: 'p1', logged_time: `${at(5)} 10:00:00` });
    await sync.syncRange(branchId, month, monthEnd(month));
    expect((await statuses()).get(at(5))).toMatchObject({ autoLeave: null, clockIn: expect.any(Date) });
    expect(await paidIn()).toEqual([at(10), at(15), at(20)]);

    await attendance.mark(user, { staffId, date: at(10), status: 'ABSENT' } as never);
    expect((await statuses()).get(at(10))!.status).toBe('ABSENT');
    expect(await paidIn()).toEqual([at(15), at(20), at(25)]);
  });

  it('approves saved leave only when it is unlocked, on top of the monthly 3', async () => {
    const rule = (await rules.findAll(branchId))[0];
    await rules.update(branchId, rule.id, user, { name: rule.name, entries: [], basicPerMonth: 3, savedPerMonth: 1, basicFrom: rule.basicFrom });
    const apply = (from: string, to: string) => leave.create(branchId, { staffId, type: 'SAVED', startDate: from, endDate: to });
    const many = await apply(at(1), at(5));
    await expect(leave.approve(many.id, branchId, staffId)).rejects.toThrow(/can use 4 saved day\(s\).*5 were asked for/);
    // The four saved days unlocked on the 1st of `month`; the 10th was absent.
    const one = await apply(at(10), at(10));
    await leave.approve(one.id, branchId, staffId);
    expect((await statuses()).get(at(10))).toMatchObject({ status: 'PAID_LEAVE', autoLeave: 'SAVED' });
    expect(await paidIn()).toEqual([at(10), at(15), at(20), at(25)]);
    expect((await basic.overview(branchId, at(1).slice(0, 7)))[0]).toMatchObject({ basicUsed: 3, basicPerMonth: 3, savedAvailable: 3, savedWaiting: 1 });

    // Ahead of time: shown as leave at once, given back when they work that day.
    const next = isoDay(new Date(today.getTime() + 86_400_000));
    await leave.approve((await apply(next, next)).id, branchId, staffId);
    expect((await statuses()).get(next)).toMatchObject({ status: 'PAID_LEAVE', autoLeave: 'SAVED' });
    expect((await basic.overview(branchId))[0].savedAvailable).toBe(2);
    await prisma.attendance.updateMany({ where: { staffId, date: day(next) }, data: { status: 'PRESENT', autoLeave: null } });
    expect((await basic.overview(branchId))[0].savedAvailable).toBe(3);
  });

  it('salary does not cut paid leave, and an approved salary freezes the days', async () => {
    const period = { staffId, periodStart: at(1), periodEnd: isoDay(monthEnd(month)), baseSalary: 30_000 };
    const p = await payroll.generate(branchId, period as never);
    expect(p.daysAbsent).toBe(0);
    await payroll.approve(p.id, branchId, staffId, {});
    const before = await paidIn();
    const rule = (await rules.findAll(branchId))[0];
    await rules.update(branchId, rule.id, user, { name: rule.name, entries: [], basicPerMonth: 1, savedPerMonth: 1, basicFrom: rule.basicFrom });
    expect(await paidIn()).toEqual(before);
    await prisma.payroll.deleteMany({ where: { id: p.id } });
    await basic.apply({ branchId });
    // 1 monthly, 1 saved day they applied for, and 2 more saved days by themselves.
    expect((await paidIn()).length).toBe(4);
    expect((await basic.overview(branchId))[0].savedAvailable).toBe(1);
  });

  it('pays unused monthly days as overtime at the daily rate, for whole finished months only', async () => {
    const s = await makeStaff('sumi', null);
    const rule = (await rules.findAll(branchId))[0];
    await rules.update(branchId, rule.id, user, { name: rule.name, entries: [], basicPerMonth: 3, savedPerMonth: 0, basicFrom: rule.basicFrom });
    await prisma.staff.update({ where: { id: s.id }, data: { leaveRuleId: rule.id } });
    const days = monthEnd(month).getUTCDate();
    const period = { staffId: s.id, periodStart: at(1), periodEnd: at(days), baseSalary: days * 100_000 }; // 1,000 taka a day
    const pay = (over: object = {}) => payroll.generate(branchId, { ...period, ...over } as never);

    const none = await pay();
    expect([none.unusedLeaveDays, none.notes]).toEqual([0, expect.stringContaining('no attendance')]);

    // One absence: 1 PL used, 2 unused days paid on top of the full salary and a bonus.
    await attendance.mark(user, { staffId: s.id, date: at(7), status: 'ABSENT' } as never);
    const p = await pay({ bonuses: 50_000, notes: 'Eid' });
    expect([p.unusedLeaveDays, Number(p.unusedLeavePay), Number(p.bonuses), Number(p.deductions)]).toEqual([2, 200_000, 250_000, 0]);
    expect(Number(p.netPayable)).toBe(days * 100_000 + 250_000);
    expect(p.notes).toBe('Eid | Unused leave: 2d paid as overtime');

    // Part of a month, a month that is not over, or one they joined in: nothing, and the note says why.
    expect(await pay({ periodEnd: at(days - 1) })).toMatchObject({ unusedLeaveDays: 0, notes: expect.stringContaining('not the whole month') });
    const next = addMonths(today, 1);
    expect(await pay({ periodStart: isoDay(next), periodEnd: isoDay(monthEnd(next)) })).toMatchObject({ unusedLeaveDays: 0, notes: expect.stringContaining('not over') });
    await prisma.staff.update({ where: { id: s.id }, data: { hireDate: day(at(5)) } });
    expect(await pay()).toMatchObject({ unusedLeaveDays: 0, notes: expect.stringContaining('joined during the month') });
    await prisma.staff.update({ where: { id: s.id }, data: { hireDate: day('2020-01-01') } });

    // All 3 used, or more: nothing extra, the 4th absence is cut as before.
    for (const n of [8, 9, 10]) await attendance.mark(user, { staffId: s.id, date: at(n), status: 'ABSENT' } as never);
    const full = await pay();
    expect([full.unusedLeaveDays, full.daysAbsent, Number(full.deductions), Number(full.bonuses)]).toEqual([0, 1, 100_000, 0]);
  });

  it('cuts salary structure deductions in full: taka in the structure, paisa on the payroll', async () => {
    const s = await makeStaff('jamal', null);
    const structure = await prisma.salaryStructure.create({
      data: { branchId, name: 'Waiter', components: { create: [{ name: 'Basic', type: 'EARNING', amount: 15_000 }, { name: 'Fund', type: 'DEDUCTION', amount: 500 }] } },
    });
    await prisma.staff.update({ where: { id: s.id }, data: { salaryStructureId: structure.id } });
    const period = { staffId: s.id, periodStart: at(1), periodEnd: isoDay(monthEnd(month)) };
    // The dialog shows taka and sends paisa.
    expect(await payroll.getPrefillForStaff(branchId, s.id)).toMatchObject({ baseSalary: 15_000, structure: { deductions: 500 } });
    // Salary from the dialog, and from the structure when none is sent.
    for (const baseSalary of [1_500_000, 0]) {
      const p = await payroll.generate(branchId, { ...period, baseSalary, deductions: 10_000 } as never);
      expect([Number(p.baseSalary), Number(p.deductions), Number(p.netPayable)]).toEqual([1_500_000, 60_000, 1_440_000]);
    }
  });

  it('works for staff without a device, whose absences are set by hand', async () => {
    const s = await makeStaff('karim', null);
    const rule = (await rules.findAll(branchId))[0];
    await rules.update(branchId, rule.id, user, { name: rule.name, entries: [], basicPerMonth: 3, savedPerMonth: 0, basicFrom: rule.basicFrom });
    await prisma.staff.update({ where: { id: s.id }, data: { leaveRuleId: rule.id } });
    const got: string[] = [];
    for (const n of [1, 2, 3, 4]) got.push((await attendance.mark(user, { staffId: s.id, date: at(n), status: 'ABSENT' } as never)).status);
    expect(got).toEqual(['PAID_LEAVE', 'PAID_LEAVE', 'PAID_LEAVE', 'ABSENT']);
  });

  it('marks approved annual and sick leave, without using the 3 monthly days', async () => {
    const s = await makeStaff('nasir', 'p9');
    const rule = (await rules.findAll(branchId))[0];
    await prisma.staff.update({ where: { id: s.id }, data: { leaveRuleId: rule.id } });
    await rules.update(branchId, rule.id, user, { name: rule.name, basicPerMonth: 3, savedPerMonth: 1, basicFrom: rule.basicFrom, entries: [{ leaveType: 'ANNUAL', annualGrant: 10 }, { leaveType: 'SICK', annualGrant: 5 }] });
    // Absent on the 3rd to the 12th; at work on the other days.
    logs = daysBetween(month, monthEnd(month)).filter((d) => d.getUTCDate() < 3 || d.getUTCDate() > 12).map((d) => ({ uid: isoDay(d), person_identifier: 'p9', logged_time: `${isoDay(d)} 10:00:00` }));
    await sync.syncRange(branchId, month, monthEnd(month));
    const show = async () => Object.fromEntries([...(await statuses(s.id))].filter(([d]) => d >= at(3) && d <= at(12)).map(([d, r]) => [Number(d.slice(8)), `${r.status}/${r.autoLeave}`]));
    // One day an admin already marked PL by hand, and one refused.
    await attendance.mark(user, { staffId: s.id, date: at(3), status: 'PAID_LEAVE' } as never);
    await attendance.mark(user, { staffId: s.id, date: at(12), status: 'ABSENT' } as never);

    const approve = async (type: 'ANNUAL' | 'SICK', a: number, b: number) => leave.approve((await leave.create(branchId, { staffId: s.id, type, startDate: at(a), endDate: at(b) })).id, branchId, staffId);
    await approve('ANNUAL', 3, 6);
    await approve('SICK', 7, 8);
    expect(await show()).toEqual({
      3: 'PAID_LEAVE/LEAVE', 4: 'PAID_LEAVE/LEAVE', 5: 'PAID_LEAVE/LEAVE', 6: 'PAID_LEAVE/LEAVE',
      7: 'SICK_LEAVE/LEAVE', 8: 'SICK_LEAVE/LEAVE',
      9: 'PAID_LEAVE/BASIC', 10: 'PAID_LEAVE/BASIC', 11: 'PAID_LEAVE/BASIC', // still 3 monthly days
      12: 'ABSENT/null',
    });
    expect((await basic.overview(branchId, at(1).slice(0, 7))).find((x) => x.staffId === s.id)).toMatchObject({ basicUsed: 3, annualLeft: 6, sickLeft: 3, casualLeft: null });

    // The next sync changes nothing, and an admin's later choice is kept.
    await sync.syncRange(branchId, month, monthEnd(month));
    await attendance.mark(user, { staffId: s.id, date: at(4), status: 'ABSENT' } as never);
    await sync.syncRange(branchId, month, monthEnd(month));
    expect(await show()).toMatchObject({ 3: 'PAID_LEAVE/LEAVE', 4: 'ABSENT/null', 7: 'SICK_LEAVE/LEAVE', 9: 'PAID_LEAVE/BASIC' });
    // Approving leave on a day the admin had refused puts it back.
    await approve('ANNUAL', 12, 12);
    expect((await show())[12]).toBe('PAID_LEAVE/LEAVE');

    // After the salary is approved the days stay, and the admin is told.
    await prisma.payroll.create({ data: { branchId, staffId: s.id, periodStart: day(at(1)), periodEnd: monthEnd(month), baseSalary: 1, netPayable: 1, status: 'APPROVED' } });
    const late = await approve('SICK', 4, 4);
    expect(late.balanceWarning).toMatch(/already approved/);
    expect((await show())[4]).toBe('ABSENT/null');
  });

  it('gives only the leave in the rule, and starts over on 1 January', async () => {
    const s = await makeStaff('mina', null);
    const rule = (await rules.findAll(branchId))[0];
    await rules.update(branchId, rule.id, user, { name: rule.name, basicPerMonth: 3, savedPerMonth: 1, savedUnlockMonths: 3, basicFrom: rule.basicFrom, entries: [{ leaveType: 'SICK', annualGrant: 6 }] });
    await prisma.staff.update({ where: { id: s.id }, data: { leaveRuleId: rule.id } });
    // An old running total is ignored.
    await prisma.leaveBalance.create({ data: { branchId, staffId: s.id, leaveType: 'CASUAL', balance: 32 } });
    const mine = async () => (await basic.overview(branchId)).find((x) => x.staffId === s.id)!;
    expect(await mine()).toMatchObject({ sickLeft: 6, casualLeft: null, annualLeft: null, savedAvailable: 3, savedWaiting: 2, nextUnlockOn: '2027-04-01' });
    const apply = (type: 'SICK' | 'CASUAL' | 'SAVED', startDate: string, endDate: string) => leave.create(branchId, { staffId: s.id, type, startDate, endDate });
    await expect(apply('CASUAL', '2026-12-08', '2026-12-08')).rejects.toThrow(/does not give casual leave/);
    const old = await prisma.leaveApplication.create({ data: { branchId, staffId: s.id, type: 'CASUAL', startDate: day('2026-12-08'), endDate: day('2026-12-08') } });
    await expect(leave.approve(old.id, branchId, staffId)).rejects.toThrow(/does not give casual leave/);
    await leave.reject(old.id, branchId, staffId);

    // 4 days in 2026 and 1 in 2027: each year pays for its own.
    const over = await apply('SICK', '2026-12-28', '2027-01-01');
    expect((await leave.findAll(branchId, s.id)).find((l) => l.id === over.id)).toMatchObject({ balance: 6, balanceAfter: 2 });
    expect(await leave.approve(over.id, branchId, staffId)).toMatchObject({ balanceAfter: 2, balanceWarning: null });
    expect((await mine()).sickLeft).toBe(2);
    expect(await leave.approve((await apply('SICK', '2026-12-01', '2026-12-03')).id, branchId, staffId)).toMatchObject({ balanceAfter: -1, balanceWarning: expect.stringContaining('1 day(s) over') });
    await expect(leave.approve((await apply('SAVED', '2026-12-31', '2027-01-01')).id, branchId, staffId)).rejects.toThrow(/separately/);

    jest.setSystemTime(new Date('2026-12-31T19:00:00.000Z')); // 1 January, 1 am in Dhaka
    try {
      expect(await mine()).toMatchObject({ sickLeft: 5, savedAvailable: 0, savedWaiting: 0, nextUnlockOn: '2027-04-01' });
    } finally {
      jest.setSystemTime(new Date('2026-12-10T06:00:00.000Z'));
    }
  });

  it('the December salary can be made on 31 December: 3 monthly and 3 saved days paid, the rest cut, unused ones paid', async () => {
    const a = await makeStaff('dec1', null);
    const b = await makeStaff('dec2', null);
    const rule = (await rules.findAll(branchId))[0];
    await rules.assign(branchId, rule.id, user, { staffIds: [a.id, b.id] });
    jest.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
    try {
      for (const n of ['05', '08', '12', '15', '19', '22', '26']) await attendance.mark(user, { staffId: a.id, date: `2026-12-${n}`, status: 'ABSENT' } as never);
      await attendance.mark(user, { staffId: b.id, date: '2026-12-05', status: 'ABSENT' } as never);
      const pay = (staff: string) => payroll.generate(branchId, { staffId: staff, periodStart: '2026-12-01', periodEnd: '2026-12-31', baseSalary: 3_100_000 } as never);
      const [pa, pb] = [await pay(a.id), await pay(b.id)];
      expect([pa.daysAbsent, Number(pa.netPayable)]).toEqual([1, 3_000_000]);
      expect([...(await statuses(a.id)).values()].map((r) => r.autoLeave).sort()).toEqual(['BASIC', 'BASIC', 'BASIC', 'SAVED', 'SAVED', 'SAVED', null]);
      expect((await basic.overview(branchId)).filter((x) => [a.id, b.id].includes(x.staffId)).map((x) => x.savedAvailable)).toEqual([0, 3]);
      expect([pb.unusedLeaveDays, Number(pb.netPayable)]).toEqual([2, 3_300_000]);
    } finally {
      jest.setSystemTime(new Date('2026-12-10T06:00:00.000Z'));
    }
  });

  it('marks approved leave for staff with no leave rule, and touches nothing else', async () => {
    const s = await makeStaff('tania', null);
    for (const n of [2, 3]) await attendance.mark(user, { staffId: s.id, date: at(n), status: 'ABSENT' } as never);
    await leave.approve((await leave.create(branchId, { staffId: s.id, type: 'SICK', startDate: at(3), endDate: at(4) })).id, branchId, staffId);
    const got = await statuses(s.id);
    expect([2, 3, 4].map((n) => got.get(at(n))?.status)).toEqual(['ABSENT', 'SICK_LEAVE', 'SICK_LEAVE']);
    expect((await basic.overview(branchId)).find((x) => x.staffId === s.id)).toMatchObject({ basicPerMonth: null, sickLeft: null, annualLeft: null });
  });

  it('refuses a rule without a start month, and an empty one', async () => {
    await expect(rules.create(branchId, user, { name: 'A', entries: [], basicPerMonth: 3 })).rejects.toThrow(/month/);
    await expect(rules.create(branchId, user, { name: 'A', entries: [] })).rejects.toThrow(/At least one/);
  });
});
