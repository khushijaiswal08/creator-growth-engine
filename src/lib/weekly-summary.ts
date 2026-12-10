import { attributionTotals } from "@/lib/amazon-stats";
import { amazonShown, BRANDS } from "@/lib/brands";
import { db } from "@/lib/db";
import { dayValueInZone, formatDay, formatDollars } from "@/lib/format";
import { formatUsd } from "@/lib/model-prices";
import { brandTargets, personStats, replyRate } from "@/lib/outreach-stats";
import { figuresFor, previousPeriod, resolvePeriod } from "@/lib/performance-stats";
import { attributionCoverage } from "@/lib/report-status";

/**
 * The Monday email: last week, brand by brand. Every count uses the same
 * definitions as Reports > Performance (figuresFor), so the email and the
 * report's "Last week" always show the same numbers. The brands are kept
 * apart: each gets its own block, never a combined total.
 */

/** A figure for last week and the week before it. */
type Pair = { now: number; before: number };

/** What creator links sold on Amazon last week, from the Attribution uploads, or why it is not known. */
type AmazonWeek =
  /** No Attribution file covers any day of last week: the sales are not known (not zero). */
  | { covered: 0; days: number }
  | {
      covered: number;
      days: number;
      orders: number;
      salesUsd: number;
      /** The week before, when a file covers it too; null when it is not known. */
      before: { orders: number; salesUsd: number } | null;
    };

type BrandWeek = {
  brandId: string;
  brand: string;
  weeklyTarget: number;
  messagesByPerson: { name: string; count: number; creators: number; replies: number; rate: number | null }[];
  scoringCostUsd: number;
  scoringRuns: number;
  messages: Pair;
  replies: Pair;
  giftsShipped: Pair;
  /** Creators with at least one post last week (a post counts on the day it went up, or the day it was added). */
  posted: Pair;
  newCreators: Pair;
  /** Creators changed to No content last week who did not also post that week. */
  noContent: Pair;
  /** Creators who posted ÷ (posted + No content), in whole percent; null when neither happened. */
  contentRate: { now: number | null; before: number | null };
  amazon: AmazonWeek;
};

type WeekSummary = { from: Date; to: Date; brands: BrandWeek[] };

const pair = (now: number, before: number): Pair => ({ now, before });

/** The week that just finished (Monday to Sunday in the app's time zone), per brand. */
export async function weeklySummary(now = new Date()): Promise<WeekSummary> {
  const week = resolvePeriod("last-week", undefined, undefined, now);
  const weekBefore = previousPeriod(week);
  const { from, to } = week;
  const inWeek = { gte: from, lt: to };

  const targets = await brandTargets(BRANDS.map((brand) => brand.id));
  // One brand after the other: each runs about forty counts, and the scheduler's connection pool is small.
  const brands: BrandWeek[] = [];
  for (const brand of BRANDS) {
    const campaign = { brandId: brand.id };
    const [people, figures, before, scoring, coverage, coverageBefore] = await Promise.all([
      personStats({ from, to }, campaign),
      figuresFor(week, campaign),
      figuresFor(weekBefore, campaign),
      db.scoringRun.aggregate({ where: { startedAt: inWeek, campaign }, _sum: { estimatedCostUsd: true }, _count: { _all: true } }),
      attributionCoverage(brand.id, week),
      attributionCoverage(brand.id, weekBefore),
    ]);
    let amazon: AmazonWeek = { covered: 0, days: coverage.days };
    if (coverage.covered > 0) {
      const [links, linksBefore] = await Promise.all([
        attributionTotals({ campaign }, week),
        coverageBefore.covered > 0 ? attributionTotals({ campaign }, weekBefore) : Promise.resolve(null),
      ]);
      amazon = {
        covered: coverage.covered,
        days: coverage.days,
        orders: links.purchases,
        salesUsd: links.productSales,
        before: linksBefore ? { orders: linksBefore.purchases, salesUsd: linksBefore.productSales } : null,
      };
    }
    const messagesByPerson = people.map((person) => ({ name: person.name, count: person.messages, creators: person.creators, replies: person.replies, rate: replyRate(person) }));
    brands.push({
      brandId: brand.id,
      brand: brand.name,
      weeklyTarget: targets.get(brand.id)?.weekly ?? 0,
      messagesByPerson,
      scoringCostUsd: Number(scoring._sum.estimatedCostUsd ?? 0),
      scoringRuns: scoring._count._all,
      messages: pair(figures.messages, before.messages),
      replies: pair(figures.replies, before.replies),
      giftsShipped: pair(figures.giftsShipped, before.giftsShipped),
      posted: pair(figures.posted, before.posted),
      newCreators: pair(figures.creatorsAdded, before.creatorsAdded),
      noContent: pair(figures.noContent, before.noContent),
      contentRate: { now: figures.contentRate, before: before.contentRate },
      amazon,
    });
  }
  return { from, to, brands };
}

/** "(3 more than the week before)", "(2 fewer than the week before)" or "(same as the week before)". */
export function changeText(now: number, before: number): string {
  const delta = now - before;
  if (delta === 0) return "(same as the week before)";
  return `(${Math.abs(delta).toLocaleString("en-US")} ${delta > 0 ? "more" : "fewer"} than the week before)`;
}

/** The same, for dollars: "($40 more than the week before)". */
export function moneyChangeText(now: number, before: number): string {
  const delta = Math.round(now) - Math.round(before);
  if (delta === 0) return "(same as the week before)";
  return `(${formatDollars(Math.abs(delta))} ${delta > 0 ? "more" : "less"} than the week before)`;
}

/** The content rate with its change in points, or a dash when nobody posted or was closed. */
export function rateText(now: number | null, before: number | null): string {
  if (now === null) return "– (nobody posted or was closed as No content)";
  if (before === null) return `${now}%`;
  const delta = now - before;
  if (delta === 0) return `${now}% (same as the week before)`;
  return `${now}% (${Math.abs(delta)} points ${delta > 0 ? "up on" : "down on"} the week before)`;
}

/** The Amazon line of one brand. */
export function amazonLine(amazon: AmazonWeek): string {
  if (amazon.covered === 0 || !("orders" in amazon)) return "Amazon from creator links: no Attribution report covers last week yet (upload it on Reports > Amazon sales)";
  const part = amazon.covered < amazon.days ? ` The uploaded report covers ${amazon.covered} of the ${amazon.days} days.` : "";
  const orders = (count: number) => `${count} ${count === 1 ? "order" : "orders"}`;
  const change = amazon.before
    ? ` (week before: ${orders(amazon.before.orders)}, ${formatDollars(amazon.before.salesUsd)}; sales ${moneyChangeText(amazon.salesUsd, amazon.before.salesUsd).slice(1, -1)})`
    : " (no report covers the week before, so no comparison)";
  return `Amazon from creator links: ${orders(amazon.orders)}, ${formatDollars(amazon.salesUsd)} in sales${change}.${part}`;
}

/**
 * The Performance report for exactly that week and that brand. Dates rather than "last week", so the link
 * still shows the same week when it is opened later.
 */
export function reportLink(baseUrl: string, brandId: string, week: { from: Date; to: Date }): string {
  const first = dayValueInZone(week.from);
  const last = dayValueInZone(new Date(week.to.getTime() - 1));
  return `${baseUrl.replace(/\/+$/, "")}/reports/performance?period=custom&from=${first}&to=${last}&brand=${encodeURIComponent(brandId)}`;
}

/** Plain text, so it reads the same in every mail client. baseUrl is the site's address, for the report links. */
export function summaryText(summary: WeekSummary, baseUrl = ""): { subject: string; text: string } {
  const lastDay = new Date(summary.to.getTime() - 1);
  const subject = `Creator Setu: week of ${formatDay(summary.from)} to ${formatDay(lastDay)}`;
  const lines = [subject, ""];
  for (const brand of summary.brands) {
    lines.push(brand.brand);
    lines.push(`  Messages sent: ${brand.messages.now} ${changeText(brand.messages.now, brand.messages.before)}${brand.weeklyTarget > 0 ? `, target ${brand.weeklyTarget} per person` : ""}`);
    for (const person of brand.messagesByPerson) {
      lines.push(`    ${person.name}: ${person.count} vs target ${brand.weeklyTarget}, ${person.replies} replies${person.rate !== null ? ` (${person.rate}% of ${person.creators} creators)` : ""}`);
    }
    lines.push(`  Replies logged: ${brand.replies.now} ${changeText(brand.replies.now, brand.replies.before)}`);
    lines.push(`  Gifts shipped: ${brand.giftsShipped.now} ${changeText(brand.giftsShipped.now, brand.giftsShipped.before)}`);
    lines.push(`  Creators who posted: ${brand.posted.now} ${changeText(brand.posted.now, brand.posted.before)}`);
    lines.push(`  Took a gift, never posted (changed to No content): ${brand.noContent.now} ${changeText(brand.noContent.now, brand.noContent.before)}`);
    lines.push(`  Content rate: ${rateText(brand.contentRate.now, brand.contentRate.before)}`);
    lines.push(`  Creators added: ${brand.newCreators.now} ${changeText(brand.newCreators.now, brand.newCreators.before)}`);
    // No Amazon line for a brand with no Amazon tools (Ridhi, 10 Dec 2026).
    if (amazonShown(brand.brandId)) lines.push(`  ${amazonLine(brand.amazon)}`);
    if (brand.scoringRuns > 0) lines.push(`  AI scoring: ${brand.scoringRuns} runs, about ${formatUsd(brand.scoringCostUsd)}`);
    if (baseUrl) lines.push(`  Full report: ${reportLink(baseUrl, brand.brandId, summary)}`);
    lines.push("");
  }
  lines.push("Sent by Creator Setu every Monday. Figures are the week just finished, counted the same way as Reports > Performance.");
  lines.push("Amazon sales are what Amazon's Attribution report credits to each creator's own link; they show once that report is uploaded.");
  return { subject, text: lines.join("\n") };
}
