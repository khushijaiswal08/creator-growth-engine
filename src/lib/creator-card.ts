import type { CreatorStatus } from "@prisma/client";
import { DAY_MS, dayValueInZone, formatDollars, plural, wholePercent } from "@/lib/format";
import type { StatusTone } from "@/lib/status";

/**
 * The creator card's rules, pure and tested: Rachna's grade for a creator
 * from their history with us, her verdict in her own words, and the figures
 * the card shows. The numbers come from what the portal has recorded: gifts,
 * posts, the latest views/likes/clicks/sales logged on each post, and the
 * Amazon Creator Connections fields. Nothing here reads a database.
 */

export type CreatorStats = {
  gifts: number;
  /** Amazon price of the gifted products, summed, in US dollars. */
  giftValueUsd: number;
  posts: number;
  /** Collaborations where content arrived. */
  delivered: number;
  /** Collaborations closed because the content never came. */
  noContent: number;
  /** Gifts still open: shipped, delivered or waiting for content. */
  pending: number;
  /** Latest views across the posts, summed. */
  reach: number;
  /** Latest likes + comments + shares across the posts. */
  engagements: number;
  clicks: number;
  salesUsd: number;
  followers: number;
  fitScore: number | null;
  lastGiftAt: Date | null;
  amazonTier: string | null;
  /** Where the open collaboration stands, and for how many days its next step has been due. */
  stage?: CreatorStatus | null;
  dueDays?: number | null;
};

export type Grade = "star" | "good" | "mixed" | "waiting" | "risky" | "new";

export const GRADES: Record<Grade, { label: string; tone: StatusTone }> = {
  star: { label: "Star", tone: "success" },
  good: { label: "Good bet", tone: "success" },
  mixed: { label: "Hit and miss", tone: "warning" },
  waiting: { label: "Gift landed, waiting", tone: "info" },
  risky: { label: "Took the gift, no post", tone: "danger" },
  new: { label: "New face", tone: "neutral" },
};

/** Days after the last gift before "waiting" turns into a chase. */
export const PATIENCE_DAYS = 21;

/**
 * Content they delivered: post links on file, or collaborations marked posted or
 * completed when the links were never recorded (the imported sheet, Amazon
 * Creator Connections), whichever is more.
 */
export function contentCount(s: Pick<CreatorStats, "posts" | "delivered">): number {
  return Math.max(s.posts, s.delivered);
}

/** Posted or no-content outcomes as a share, null before anything finished. */
export function contentRate(s: Pick<CreatorStats, "delivered" | "noContent">): number | null {
  return wholePercent(s.delivered, s.delivered + s.noContent);
}

export function reachPerPost(s: Pick<CreatorStats, "reach" | "posts">): number | null {
  return s.posts > 0 && s.reach > 0 ? Math.round(s.reach / s.posts) : null;
}

/** How a post's reach compares with the follower count: 2 means a post reaches twice the followers. */
export function reachMultiple(s: Pick<CreatorStats, "reach" | "posts" | "followers">): number | null {
  const perPost = reachPerPost(s);
  if (perPost === null || s.followers <= 0) return null;
  return Math.round((perPost / s.followers) * 10) / 10;
}

export function engagementRate(s: Pick<CreatorStats, "reach" | "engagements">): number | null {
  return s.reach > 0 ? Math.round((s.engagements / s.reach) * 1000) / 10 : null;
}

/**
 * The grade. Two or more posts with at least 80% of collaborations delivered
 * is a star; one delivery with a decent rate is a good bet; a poor rate is hit
 * and miss. A gift with no post yet is "waiting" until a no-content outcome
 * makes it "risky". Nobody we have gifted is "new".
 */
export function gradeCreator(s: CreatorStats): Grade {
  const content = contentCount(s);
  if (s.gifts === 0 && content === 0) return s.noContent > 0 ? "risky" : "new";
  if (content === 0) return s.noContent > 0 ? "risky" : "waiting";
  const rate = contentRate(s) ?? 100;
  if (content >= 2 && rate >= 80) return "star";
  if (rate >= 60) return "good";
  return "mixed";
}

/** Rachna's grade for a list row (Ranking, Invite back): the track record plus what a list knows. Lists carry no reach, clicks, sales or gift value, so those count as zero. */
export function gradeFromRecord(
  record: Pick<CreatorStats, "gifts" | "posts" | "delivered" | "noContent" | "pending"> | undefined,
  known: Pick<CreatorStats, "followers" | "lastGiftAt" | "amazonTier">,
): Grade {
  return gradeCreator({
    gifts: record?.gifts ?? 0,
    giftValueUsd: 0,
    posts: record?.posts ?? 0,
    delivered: record?.delivered ?? 0,
    noContent: record?.noContent ?? 0,
    pending: record?.pending ?? 0,
    reach: 0,
    engagements: 0,
    clicks: 0,
    salesUsd: 0,
    fitScore: null,
    ...known,
  });
}

export type Verdict = { grade: Grade; label: string; tone: StatusTone; pose: "cheer" | "point" | "think" | "worried" | "idle" | "happy"; text: string };

const count = (value: number) => (value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 10_000 ? `${Math.round(value / 1000)}K` : value >= 1_000 ? `${(value / 1000).toFixed(1)}K` : String(value));

/** Rachna's verdict: the grade, her face, and a line in her voice, built only from the figures. */
export function rachnaVerdict(s: CreatorStats, now = new Date()): Verdict {
  const grade = gradeCreator(s);
  const { label, tone } = GRADES[grade];
  const rate = contentRate(s);
  const flourish: string[] = [];
  if (s.salesUsd > 0) flourish.push(`${formatDollars(s.salesUsd)} in Amazon sales from their content, real money.`);
  else if (s.clicks > 0) flourish.push(`${plural(s.clicks, "click")} to Amazon so far.`);
  const multiple = reachMultiple(s);
  const perPost = reachPerPost(s);
  if (multiple !== null && multiple >= 1.5) flourish.push(`Posts reach ${multiple}× the follower count.`);
  else if (perPost !== null) flourish.push(`About ${count(perPost)} views a post.`);
  const extra = flourish.length > 0 ? ` ${flourish.join(" ")}` : "";
  const content = contentCount(s);
  // "3 posts" when the links are on file, "3 collaborations" when only the outcome is.
  const delivered = s.posts >= content ? plural(content, "post") : plural(content, "collaboration");
  const fromGifts = s.gifts > 0 ? `from ${plural(s.gifts, "gift")}` : "without a gift from us";

  switch (grade) {
    case "star":
      return { grade, label, tone, pose: "cheer", text: `Total gem. ${delivered} ${fromGifts}${rate !== null ? `, ${rate}% delivered` : ""}. ${s.gifts > 0 ? "Gift again without a second thought." : "Keep them close."}${extra}` };
    case "good":
      return { grade, label, tone, pose: "happy", text: `Solid. ${delivered} ${fromGifts}${rate !== null ? `, ${rate}% delivered` : ""}. Worth another gift.${extra}` };
    case "mixed":
      return { grade, label, tone, pose: "think", text: `Hit and miss. ${delivered} ${fromGifts}${rate !== null ? `, only ${rate}% delivered` : ""}. Nudge before the next gift.${extra}` };
    case "waiting": {
      const days = s.lastGiftAt ? Math.max(0, Math.floor((now.getTime() - s.lastGiftAt.getTime()) / DAY_MS)) : null;
      if (days !== null && days > PATIENCE_DAYS) return { grade, label, tone, pose: "worried", text: `Gift landed ${days} days ago and still no post. Time to chase, nicely.` };
      return { grade, label, tone, pose: "point", text: days !== null ? `Gift landed ${days === 0 ? "today" : `${days} days ago`}, no post yet. Give it till day ${PATIENCE_DAYS}, then chase.` : `Gift on its way, no post yet. Give it till day ${PATIENCE_DAYS} after it lands.` };
    }
    case "risky":
      return { grade, label, tone, pose: "worried", text: `Took ${s.noContent === 1 ? "a gift" : plural(s.noContent, "gift")} and never posted. I'd skip the next one unless they explain.` };
    default: {
      const nowLine = stageLine(s);
      if (nowLine) return { grade, label, tone, pose: nowLine.pose, text: `${nowLine.text}${amazonLine(s)}` };
      return {
        grade,
        label,
        tone,
        pose: "idle",
        text: `Fresh face, no history with us yet. ${s.fitScore !== null ? `Fit score ${s.fitScore}; a first gift is the test.` : "A first gift is the test."}${amazonLine(s)}`,
      };
    }
  }
}

function amazonLine(s: CreatorStats): string {
  if (!s.amazonTier) return "";
  return ` They're ${/^[aeiou]/i.test(s.amazonTier) ? "an" : "a"} ${s.amazonTier} creator on Amazon, promising.`;
}

/** For someone not gifted yet: what the open conversation needs, in her words. Null when there is nothing live. */
function stageLine(s: CreatorStats): { pose: Verdict["pose"]; text: string } | null {
  const days = s.dueDays ?? 0;
  switch (s.stage) {
    case "replied":
    case "negotiating":
      return days >= 7
        ? { pose: "worried", text: `Replied and has been waiting on us for ${days} days. Answer today, before they go cold.` }
        : { pose: "point", text: "They replied! Answer while it's fresh." };
    case "interested":
    case "agreed":
      return { pose: "cheer", text: `They said yes. Send the selection link${days >= 3 ? `, it's been ${days} days` : ""} before the excitement fades.` };
    case "address_collected":
      return { pose: "point", text: "Address is in. Approve the gift and get it moving." };
    case "contacted":
    case "follow_up_due":
      return { pose: "think", text: "Messaged, no reply yet. One friendly follow-up, then let it rest." };
    case "on_hold":
      return { pose: "idle", text: "Parked for now. I'll bring them back on the date that was set." };
    default:
      return null;
  }
}

export type CampaignNumbers = { clicks: number; orders: number | null; salesUsd: number; source: "amazon" | "logged" | null };

/**
 * One collaboration's clicks and sales. Amazon Attribution's count takes over
 * from the numbers logged by hand on its posts as soon as a report has counted
 * anything for it, so nothing is counted twice. Source null: nothing on file.
 */
export function campaignNumbers(amazon: { clicks: number; purchases: number; productSales: number } | undefined, posts: readonly { clicks: number | null; salesUsd: number | null }[]): CampaignNumbers {
  if (amazon && (amazon.clicks > 0 || amazon.purchases > 0 || amazon.productSales > 0)) {
    return { clicks: amazon.clicks, orders: amazon.purchases, salesUsd: amazon.productSales, source: "amazon" };
  }
  const logged = posts.some((post) => post.clicks !== null || post.salesUsd !== null);
  const clicks = posts.reduce((sum, post) => sum + (post.clicks ?? 0), 0);
  const salesUsd = Math.round(posts.reduce((sum, post) => sum + (post.salesUsd ?? 0), 0) * 100) / 100;
  return { clicks, orders: null, salesUsd, source: logged ? "logged" : null };
}

/**
 * One month of the creator card's chart. salesUsd is what was logged by hand on posts (only for
 * campaigns Amazon Attribution does not measure); linkSalesUsd is what Attribution counted for the
 * creator's tracking links, by the month of Amazon's own report days. The two never overlap.
 */
export type MonthPoint = { month: string; label: string; gifts: number; posts: number; reach: number; salesUsd: number; linkSalesUsd: number };

/** "2026-11" -> "2026-08" for back = 3. Pure calendar arithmetic, no time zone involved. */
function monthKeyBack(key: string, back: number): string {
  const [year, month] = key.split("-").map(Number);
  const index = year * 12 + (month - 1) - back;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The calendar month an instant falls in on the team's clock (APP_TIME_ZONE), as "2026-11". */
export const monthKeyInZone = (date: Date) => dayValueInZone(date).slice(0, 7);

/**
 * Amazon Attribution sales spread over calendar months. Report rows carry plain calendar days
 * (midnight UTC); a row covering several days is shared out by the days that fall in each month.
 */
export function linkSalesByMonth(rows: readonly { periodStart: Date; periodEnd: Date; productSales: number }[], monthKeys: readonly string[]): Map<string, number> {
  const sums = new Map<string, number>(monthKeys.map((key) => [key, 0]));
  for (const row of rows) {
    const days = Math.round((row.periodEnd.getTime() - row.periodStart.getTime()) / DAY_MS) + 1;
    if (days <= 0) continue;
    for (const key of monthKeys) {
      const [year, month] = key.split("-").map(Number);
      const first = Math.max(row.periodStart.getTime(), Date.UTC(year, month - 1, 1));
      const last = Math.min(row.periodEnd.getTime(), Date.UTC(year, month, 1) - DAY_MS);
      if (last < first) continue;
      const inside = Math.round((last - first) / DAY_MS) + 1;
      sums.set(key, (sums.get(key) ?? 0) + (row.productSales * inside) / days);
    }
  }
  return new Map([...sums].map(([key, value]) => [key, Math.round(value * 100) / 100]));
}

/**
 * The last `months` calendar months on the team's clock, oldest first, with each event counted in its
 * month, and Attribution sales (from linkSalesByMonth) beside the sales logged by hand.
 */
export function monthlySeries(events: { at: Date; kind: "gift" | "post"; reach?: number; salesUsd?: number }[], months = 6, now = new Date(), linkSales?: ReadonlyMap<string, number>): MonthPoint[] {
  const current = monthKeyInZone(now);
  const points: MonthPoint[] = [];
  for (let back = months - 1; back >= 0; back--) {
    const key = monthKeyBack(current, back);
    const [year, month] = key.split("-").map(Number);
    const label = new Date(Date.UTC(year, month - 1, 15)).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    points.push({ month: key, label, gifts: 0, posts: 0, reach: 0, salesUsd: 0, linkSalesUsd: linkSales?.get(key) ?? 0 });
  }
  for (const event of events) {
    const key = monthKeyInZone(event.at);
    const point = points.find((item) => item.month === key);
    if (!point) continue;
    if (event.kind === "gift") point.gifts += 1;
    else {
      point.posts += 1;
      point.reach += event.reach ?? 0;
      point.salesUsd += event.salesUsd ?? 0;
    }
  }
  return points;
}

/** The month keys monthlySeries shows, oldest first, for loading the Attribution rows they need. */
export function seriesMonthKeys(months = 6, now = new Date()): string[] {
  const current = monthKeyInZone(now);
  return Array.from({ length: months }, (_, index) => monthKeyBack(current, months - 1 - index));
}
