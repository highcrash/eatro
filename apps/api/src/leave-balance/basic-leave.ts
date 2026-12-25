/**
 * Monthly paid leave ("basic leave"), pure date and counting rules.
 *
 * Example, 3 + 1 with a 4 month unlock: every month up to 3 absences are
 * paid automatically and 1 more day is saved. At the end of the 4th month
 * the 4 saved days unlock together; the staff member picks the dates.
 *
 * All dates are calendar days held as UTC midnight, like Attendance.date.
 */
export interface BasicPlan {
  /** Absences a month that turn into paid leave by themselves. */
  basicPerMonth: number;
  /** Days put aside every month. */
  savedPerMonth: number;
  /** Saved days unlock together after this many full months. */
  savedUnlockMonths: number;
  /** First month that counts. */
  basicFrom: Date;
}

const DAY = 86_400_000;

export const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
export const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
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

/** Saved days on a date. Only full months count: a month's day is saved when the month ends. */
export function savedDays(plan: BasicPlan, hireDate: Date, asOf: Date): SavedDays {
  const start = firstMonth(plan, hireDate);
  const months = Math.max(0, (asOf.getUTCFullYear() - start.getUTCFullYear()) * 12 + asOf.getUTCMonth() - start.getUTCMonth());
  const rounds = Math.floor(months / plan.savedUnlockMonths);
  return {
    unlocked: rounds * plan.savedUnlockMonths * plan.savedPerMonth,
    waiting: (months - rounds * plan.savedUnlockMonths) * plan.savedPerMonth,
    nextUnlockOn: addMonths(start, (rounds + 1) * plan.savedUnlockMonths),
  };
}

export interface LeaveRow {
  id: string;
  date: Date;
  status: string;
  autoLeave: 'BASIC' | 'SAVED' | null;
  manualOverride: boolean;
}

export interface LeaveChange { id: string; status: 'ABSENT' | 'PAID_LEAVE'; autoLeave: 'BASIC' | 'SAVED' | null }

/**
 * What to change in one staff member's month.
 *
 * - A day of approved saved leave is paid and does not use the monthly days.
 * - A day of approved unpaid leave stays absent.
 * - Otherwise absences are paid, earliest first, until the monthly number is
 *   reached. Paid leave an admin set by hand counts towards that number.
 * - A day already paid automatically stays paid when an admin later grants
 *   an extra one by hand; it only goes back when the rule itself is lowered.
 * - `isFixed` rows (salary already approved, or an absence an admin set by
 *   hand) are counted but never changed.
 */
export function planMonth(rows: LeaveRow[], perMonth: number, savedDates: Set<string>, unpaidDates: Set<string>, isFixed: (r: LeaveRow) => boolean): LeaveChange[] {
  const changes: LeaveChange[] = [];
  const set = (r: LeaveRow, status: LeaveChange['status'], autoLeave: LeaveChange['autoLeave']) => {
    if (r.status !== status || r.autoLeave !== autoLeave) changes.push({ id: r.id, status, autoLeave });
  };
  const sorted = [...rows].sort((a, b) => a.date.getTime() - b.date.getTime());
  const open = sorted.filter((r) => !isFixed(r) && (r.autoLeave !== null || r.status === 'ABSENT'));
  const openIds = new Set(open.map((r) => r.id));
  const byHand = sorted.filter((r) => !openIds.has(r.id) && r.status === 'PAID_LEAVE' && r.autoLeave !== 'SAVED' && !savedDates.has(isoDay(r.date))).length;

  const basic: LeaveRow[] = [];
  for (const r of open) {
    const day = isoDay(r.date);
    if (savedDates.has(day)) set(r, 'PAID_LEAVE', 'SAVED');
    else if (unpaidDates.has(day)) set(r, 'ABSENT', null);
    else basic.push(r);
  }
  const already = basic.filter((r) => r.autoLeave === 'BASIC');
  const keep = already.slice(0, perMonth);
  const paid = new Set(keep.map((r) => r.id));
  let free = perMonth - byHand - keep.length;
  for (const r of basic) {
    if (!paid.has(r.id) && r.autoLeave !== 'BASIC' && free > 0) {
      paid.add(r.id);
      free -= 1;
    }
    if (paid.has(r.id)) set(r, 'PAID_LEAVE', 'BASIC');
    else set(r, 'ABSENT', null);
  }
  return changes;
}
