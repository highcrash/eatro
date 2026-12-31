/**
 * Monthly paid leave ("basic leave"), pure date and counting rules.
 *
 * Example, 3 + 1 with a 3 month unlock: every month up to 3 absences are
 * paid automatically and 1 more day is saved. At the end of the 3rd month
 * the 3 saved days unlock together, and pay for absences beyond the monthly
 * 3 by themselves. Only yearly leave such as sick leave needs an application.
 *
 * Every kind of leave starts over on 1 January.
 *
 * All dates are calendar days held as UTC midnight, like Attendance.date.
 */
export interface BasicPlan {
  /** Absences a month that turn into paid leave by themselves. */
  basicPerMonth: number;
  /** Days put aside every month, for absences beyond the monthly ones. */
  savedPerMonth: number;
  /** Saved days unlock together after this many full months. */
  savedUnlockMonths: number;
  /** First month that counts. */
  basicFrom: Date;
}

const DAY = 86_400_000;

export const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
export const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
export const yearStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
export const monthEnd = (d: Date) => new Date(addMonths(d, 1).getTime() - DAY);
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Every calendar day from `start` to `end`, both included. */
export function daysBetween(start: Date, end: Date): Date[] {
  const out: Date[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += DAY) out.push(new Date(t));
  return out;
}

/** The plan written on a leave rule, or null when automatic leave is off. */
export function planOf(rule: { basicPerMonth: number; savedPerMonth: number; savedUnlockMonths: number; basicFrom: Date | null; deletedAt?: Date | null } | null | undefined): BasicPlan | null {
  if (!rule || rule.deletedAt || !rule.basicFrom || (rule.basicPerMonth <= 0 && rule.savedPerMonth <= 0)) return null;
  return { basicPerMonth: rule.basicPerMonth, savedPerMonth: rule.savedPerMonth, savedUnlockMonths: Math.max(1, rule.savedUnlockMonths), basicFrom: monthStart(rule.basicFrom) };
}

export interface SavedDays {
  /** Days that may be used on `asOf`, before taking off the used ones. */
  unlocked: number;
  /** Days put aside that are still waiting for the next unlock. */
  waiting: number;
  nextUnlockOn: Date;
}

/** The first full month a person is on the plan. */
export function firstMonth(plan: BasicPlan, hireDate: Date): Date {
  const hired = hireDate.getUTCDate() === 1 ? monthStart(hireDate) : addMonths(hireDate, 1);
  return hired > plan.basicFrom ? hired : plan.basicFrom;
}

const later = (a: Date, b: Date) => (a > b ? a : b);
const monthsFrom = (a: Date, b: Date) => (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();

/**
 * Saved days on a date. Only full months count: a month's day is saved when
 * the month ends. They start over on 1 January, so days that would unlock
 * after the year ends are lost.
 */
export function savedDays(plan: BasicPlan, hireDate: Date, asOf: Date): SavedDays {
  const start = later(firstMonth(plan, hireDate), yearStart(asOf));
  const months = Math.max(0, monthsFrom(start, asOf));
  const rounds = Math.floor(months / plan.savedUnlockMonths);
  const next = addMonths(start, (rounds + 1) * plan.savedUnlockMonths);
  return {
    unlocked: rounds * plan.savedUnlockMonths * plan.savedPerMonth,
    waiting: (months - rounds * plan.savedUnlockMonths) * plan.savedPerMonth,
    nextUnlockOn: next.getUTCFullYear() > start.getUTCFullYear() ? addMonths(yearStart(addMonths(start, 12)), plan.savedUnlockMonths) : next,
  };
}

/** What a leave rule gives of one leave type. */
export interface Grant { annualGrant: number; accrualPerMonth: number; balanceCap: number | null }

/**
 * Days left of a yearly or monthly leave type on a date, after the `taken`
 * days of that year. Counted from 1 January, or from the month they joined.
 */
export function leaveLeft(grant: Grant, hireDate: Date, asOf: Date, taken: number): number {
  const months = Math.max(0, monthsFrom(later(yearStart(asOf), hireDate), asOf) + 1);
  const left = grant.annualGrant + grant.accrualPerMonth * months - taken;
  return grant.balanceCap === null ? left : Math.min(grant.balanceCap, left);
}

export type AutoLeaveKind = 'BASIC' | 'SAVED' | 'LEAVE';

export interface LeaveRow {
  id: string;
  date: Date;
  status: string;
  autoLeave: AutoLeaveKind | null;
  manualOverride: boolean;
}

/** What an approved leave application makes of its days. */
export interface Covered { status: 'PAID_LEAVE' | 'SICK_LEAVE'; kind: 'SAVED' | 'LEAVE' }

export interface LeaveChange { id: string; status: string; autoLeave: AutoLeaveKind | null }

/** A paid day that uses up one of the month's automatic days. */
export const usesMonthlyDay = (r: { status: string; autoLeave: string | null }) => r.status === 'PAID_LEAVE' && (r.autoLeave === null || r.autoLeave === 'BASIC');

/**
 * What to change in one staff member's month.
 *
 * - A day of approved leave (saved, annual, casual, sick) is paid and does
 *   not use the monthly days, also when an admin had marked it by hand.
 * - A day of approved unpaid leave stays absent.
 * - Otherwise absences are paid, earliest first, until the monthly number is
 *   reached, and after that from the `savedFree` unlocked saved days. Paid
 *   leave an admin set by hand counts towards the monthly number.
 * - A day already paid automatically stays paid when an admin later grants
 *   an extra one by hand; it only goes back when the rule itself is lowered.
 * - `isFixed` rows (salary already approved, or an absence an admin set by
 *   hand) are counted but never changed.
 *
 * `perMonth` is null when automatic monthly leave is off: only approved
 * leave is marked then.
 */
export function planMonth(rows: LeaveRow[], perMonth: number | null, covered: Map<string, Covered>, unpaidDates: Set<string>, isFixed: (r: LeaveRow) => boolean, savedFree = 0): LeaveChange[] {
  const changes: LeaveChange[] = [];
  const set = (r: LeaveRow, status: string, autoLeave: AutoLeaveKind | null) => {
    if (r.status !== status || r.autoLeave !== autoLeave) changes.push({ id: r.id, status, autoLeave });
  };
  const basic: LeaveRow[] = [];
  let byHand = 0;
  for (const r of [...rows].sort((a, b) => a.date.getTime() - b.date.getTime())) {
    const day = isoDay(r.date);
    const leave = covered.get(day);
    if (isFixed(r)) {
      if (usesMonthlyDay(r) && !leave) byHand += 1;
    } else if (leave) {
      if (r.status === 'ABSENT' || r.autoLeave === 'BASIC' || (r.autoLeave !== null && !r.manualOverride)) set(r, leave.status, leave.kind);
      else if (r.status === 'PAID_LEAVE' || r.status === 'SICK_LEAVE') set(r, r.status, leave.kind);
    } else if (r.status === 'ABSENT' || r.autoLeave !== null) {
      if (unpaidDates.has(day)) set(r, 'ABSENT', null);
      else basic.push(r);
    } else if (usesMonthlyDay(r)) byHand += 1;
  }
  if (perMonth === null) return changes;

  const keep = basic.filter((r) => r.autoLeave === 'BASIC').slice(0, perMonth);
  const paid = new Set(keep.map((r) => r.id));
  let free = perMonth - byHand - keep.length;
  for (const r of basic) {
    if (!paid.has(r.id) && r.autoLeave !== 'BASIC' && free > 0) {
      paid.add(r.id);
      free -= 1;
    }
    if (paid.has(r.id)) set(r, 'PAID_LEAVE', 'BASIC');
  }
  // Days already paid from the saved ones keep them before new ones get any.
  const rest = basic.filter((r) => !paid.has(r.id));
  const saved = new Set([...rest.filter((r) => r.autoLeave === 'SAVED'), ...rest.filter((r) => r.autoLeave !== 'SAVED')].slice(0, Math.max(0, savedFree)));
  for (const r of rest) {
    if (saved.has(r)) set(r, 'PAID_LEAVE', 'SAVED');
    else set(r, 'ABSENT', null);
  }
  return changes;
}
