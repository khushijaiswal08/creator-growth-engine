/**
 * Report periods shared by every report page (Performance, Amazon sales, ranking): the choices
 * in the period picker and their exact boundaries in the app time zone (APP_TIME_ZONE).
 * Moved here from performance-stats.ts unchanged, so the figures stay the same.
 */
import { DAY_MS, dayValueInZone, parseDayInZone, startOfMonthInZone, startOfQuarterInZone, startOfWeekInZone } from "@/lib/format";

export type Period = { from: Date; to: Date; label: string; key: string };

export const PERIOD_KEYS = ["this-week", "last-week", "this-month", "last-month", "this-quarter", "last-quarter", "custom"] as const;
export type PeriodKey = (typeof PERIOD_KEYS)[number];

export const PERIOD_LABELS: Record<PeriodKey, string> = {
  "this-week": "This week",
  "last-week": "Last week",
  "this-month": "This month",
  "last-month": "Last month",
  "this-quarter": "This quarter",
  "last-quarter": "Last quarter",
  custom: "Custom dates",
};

export function monthsLater(start: Date, months: number): Date {
  // Walk forward by whole months in the app zone: take the day after the last day of the target month.
  const probe = new Date(start.getTime() + months * 31 * DAY_MS + 2 * DAY_MS);
  return startOfMonthInZone(probe);
}

/** Resolves a period choice (and custom dates) to exact boundaries. Unknown input means this week. */
export function resolvePeriod(key: string | undefined, from: string | undefined, to: string | undefined, now = new Date()): Period {
  const chosen = (PERIOD_KEYS as readonly string[]).includes(key ?? "") ? (key as PeriodKey) : "this-week";
  const thisWeek = startOfWeekInZone(now);
  const thisMonth = startOfMonthInZone(now);
  const thisQuarter = startOfQuarterInZone(now);
  const thisWeekPeriod: Period = { key: "this-week", label: PERIOD_LABELS["this-week"], from: thisWeek, to: new Date(thisWeek.getTime() + 7 * DAY_MS) };
  switch (chosen) {
    case "last-week":
      return { key: chosen, label: PERIOD_LABELS[chosen], from: new Date(thisWeek.getTime() - 7 * DAY_MS), to: thisWeek };
    case "this-month":
      return { key: chosen, label: PERIOD_LABELS[chosen], from: thisMonth, to: monthsLater(thisMonth, 1) };
    case "last-month": {
      const lastMonth = startOfMonthInZone(new Date(thisMonth.getTime() - 2 * DAY_MS));
      return { key: chosen, label: PERIOD_LABELS[chosen], from: lastMonth, to: thisMonth };
    }
    case "this-quarter":
      return { key: chosen, label: PERIOD_LABELS[chosen], from: thisQuarter, to: monthsLater(thisQuarter, 3) };
    case "last-quarter": {
      const lastQuarter = startOfQuarterInZone(new Date(thisQuarter.getTime() - 2 * DAY_MS));
      return { key: chosen, label: PERIOD_LABELS[chosen], from: lastQuarter, to: thisQuarter };
    }
    case "custom": {
      const start = parseDayInZone(from);
      const end = parseDayInZone(to);
      if (start && end && end >= start) return { key: chosen, label: `${from} to ${to}`, from: start, to: new Date(end.getTime() + DAY_MS) };
      return thisWeekPeriod;
    }
    default:
      return thisWeekPeriod;
  }
}

/** The period of the same length just before this one, for the "vs previous" comparison. */
export function previousPeriod(period: Period): { from: Date; to: Date } {
  const length = period.to.getTime() - period.from.getTime();
  return { from: new Date(period.from.getTime() - length), to: period.from };
}

/**
 * The calendar months (app zone) that lie wholly inside a period, oldest first, as "2026-10" with their
 * boundaries. Monthly Amazon files (the Business Report) can only be compared over these.
 */
export function fullMonthsInside(range: { from: Date; to: Date }): { key: string; from: Date; to: Date }[] {
  const months: { key: string; from: Date; to: Date }[] = [];
  let cursor = startOfMonthInZone(range.from);
  if (cursor < range.from) cursor = monthsLater(cursor, 1);
  for (let guard = 0; guard < 120; guard += 1) {
    const next = monthsLater(cursor, 1);
    if (next > range.to) break;
    months.push({ key: dayValueInZone(cursor).slice(0, 7), from: cursor, to: next });
    cursor = next;
  }
  return months;
}

export type BucketRange = { from: Date; to: Date; unit: "week" | "month"; label: string };

/** The period split into weeks (up to about ten weeks) or months (a quarter or longer), oldest first. */
export function bucketRanges(period: { from: Date; to: Date }): BucketRange[] {
  const days = (period.to.getTime() - period.from.getTime()) / DAY_MS;
  const byMonth = days > 70;
  const ranges: BucketRange[] = [];
  let cursor = byMonth ? startOfMonthInZone(period.from) : startOfWeekInZone(period.from);
  if (cursor < period.from) cursor = period.from;
  let guard = 0;
  while (cursor < period.to && guard < 60) {
    guard += 1;
    const next = byMonth ? monthsLater(startOfMonthInZone(new Date(cursor.getTime() + DAY_MS)), 1) : new Date(startOfWeekInZone(new Date(cursor.getTime() + DAY_MS)).getTime() + 7 * DAY_MS);
    const end = next > period.to ? period.to : next;
    ranges.push({ from: cursor, to: end, unit: byMonth ? "month" : "week", label: byMonth ? dayValueInZone(cursor).slice(0, 7) : `Week of ${dayValueInZone(cursor)}` });
    cursor = end;
  }
  return ranges;
}
