import { UserPlus, Users } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { ReportStatus } from "@/components/report-status";
import { Pill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { attributionByInfluencer } from "@/lib/amazon-stats";
import { viewed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { formatCount, formatDay, formatDollars, latestDate } from "@/lib/format";
import { topFollowers } from "@/lib/profile-url";
import { withQuery } from "@/lib/query-string";
import { reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";
import { contentCount, contentRate, GRADES, gradeFromRecord } from "@/lib/creator-card";
import { describeTrackRecord, LATEST_POST_AND_GIFT, trackRecordWhere } from "@/lib/track-record";

export const metadata: Metadata = { title: "Creator ranking" };

const PAGE_SIZE = 100;

const SORTS = {
  posts: "Most content delivered",
  gifts: "Most gifts given",
  rate: "Best content rate",
  gmv: "Highest Amazon sales",
  links: "Most sales from our links",
  followers: "Most followers",
  engagement: "Highest engagement",
  recent: "Most recent collaboration",
  added: "Newest added",
} as const;
type SortKey = keyof typeof SORTS;

const WORKED = { any: "Everyone", yes: "Worked with before", no: "Never gifted" } as const;
type WorkedKey = keyof typeof WORKED;

const SORT_KEYS = Object.keys(SORTS) as SortKey[];
const WORKED_KEYS = Object.keys(WORKED) as WorkedKey[];

const TIER_ORDER = ["platinum", "gold", "silver", "bronze", "entry"];

/**
 * Every creator in view, ranked. The figures come from what the portal has
 * recorded (gifts, posts, follow-ups), from Amazon Creator Connections
 * where the creator is in that programme, and from the imported Amazon
 * Attribution reports: what the creator's tracking links sold, all time.
 */
export default async function RankingPage({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string; dir?: string; worked?: string; us?: string; tier?: string; min?: string; q?: string; page?: string }>;
}) {
  const view = viewed(await requireUser());
  const params = await searchParams;
  const sort: SortKey = SORT_KEYS.includes(params.sort as SortKey) ? (params.sort as SortKey) : "posts";
  // Every sort runs biggest or newest first; "Reverse order" turns it round (oldest first, fewest gifts first).
  const reversed = params.dir === "asc";
  const worked: WorkedKey = WORKED_KEYS.includes(params.worked as WorkedKey) ? (params.worked as WorkedKey) : "any";
  const usOnly = params.us === "1";
  const tier = (params.tier ?? "").toLowerCase();
  const minFollowers = Math.max(0, Number.parseInt(params.min ?? "0", 10) || 0);
  const q = (params.q ?? "").trim().toLowerCase();
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);

  // The track records are asked for by the same filter as the roster, so all three queries run at once.
  const [influencers, records, fromLinks, statuses] = await Promise.all([
    db.influencer.findMany({
      where: { ...view.influencers, archived: false },
      select: {
        id: true,
        name: true,
        location: true,
        createdAt: true,
        usSignal: true,
        amazonTier: true,
        amazonMonthlyGmvUsd: true,
        profiles: { select: { id: true, platform: true, handle: true, followers: true, engagementRate: true, country: true, bio: true }, orderBy: { platform: "asc" } },
        campaigns: {
          where: view.creators,
          select: LATEST_POST_AND_GIFT,
        },
      },
    }),
    trackRecordWhere({ influencer: { ...view.influencers, archived: false } }, view),
    attributionByInfluencer(view.creators),
    reportStatusFor(view),
  ]);

  const rows = influencers
    .map((row) => {
      const record = records.get(row.id);
      const followers = topFollowers(row.profiles);
      const engagement = Math.max(0, ...row.profiles.map((profile) => profile.engagementRate ?? 0));
      const lastPost = latestDate(row.campaigns.flatMap((link) => link.posts.map((post) => post.createdAt)));
      const lastGift = latestDate(row.campaigns.flatMap((link) => link.giftOrders.map((gift) => gift.shippedAt ?? gift.createdAt)));
      const us = row.usSignal !== null ? row.usSignal >= 60 : row.profiles.some((profile) => profile.country === "US") || /united states|\bUS\b|USA/i.test(row.location ?? "");
      return {
        id: row.id,
        name: row.name,
        location: row.location,
        profiles: row.profiles,
        followers,
        engagement,
        gifts: record?.gifts ?? 0,
        posts: record?.posts ?? 0,
        content: contentCount({ posts: record?.posts ?? 0, delivered: record?.delivered ?? 0 }),
        rate: contentRate({ delivered: record?.delivered ?? 0, noContent: record?.noContent ?? 0 }),
        record: describeTrackRecord(record),
        tier: row.amazonTier,
        gmv: row.amazonMonthlyGmvUsd === null ? null : Number(row.amazonMonthlyGmvUsd),
        linkOrders: fromLinks.get(row.id)?.purchases ?? 0,
        linkSales: fromLinks.get(row.id)?.productSales ?? 0,
        lastCollaboration: latestDate([lastPost, lastGift]),
        added: row.createdAt,
        us,
        grade: gradeFromRecord(record, { followers, lastGiftAt: lastGift, amazonTier: row.amazonTier }),
      };
    })
    .filter((row) => worked === "any" || (worked === "yes" ? row.gifts > 0 : row.gifts === 0))
    .filter((row) => !usOnly || row.us)
    .filter((row) => !tier || (row.tier ?? "").toLowerCase() === tier)
    .filter((row) => row.followers >= minFollowers)
    .filter((row) => !q || row.name.toLowerCase().includes(q) || row.profiles.some((profile) => profile.handle.includes(q) || (profile.bio ?? "").toLowerCase().includes(q)));

  const tierRank = (value: string | null) => (value ? TIER_ORDER.indexOf(value.toLowerCase()) : TIER_ORDER.length);
  rows.sort((a, b) => {
    switch (sort) {
      case "rate":
        return (b.rate ?? -1) - (a.rate ?? -1) || b.posts - a.posts;
      case "gmv":
        return (b.gmv ?? -1) - (a.gmv ?? -1) || tierRank(a.tier) - tierRank(b.tier);
      case "links":
        return b.linkSales - a.linkSales || b.linkOrders - a.linkOrders || b.content - a.content;
      case "followers":
        return b.followers - a.followers;
      case "engagement":
        return b.engagement - a.engagement;
      case "recent":
        return (b.lastCollaboration?.getTime() ?? 0) - (a.lastCollaboration?.getTime() ?? 0);
      case "gifts":
        return b.gifts - a.gifts || b.posts - a.posts || b.followers - a.followers;
      case "added":
        return b.added.getTime() - a.added.getTime();
      default:
        return b.content - a.content || (b.rate ?? -1) - (a.rate ?? -1) || b.followers - a.followers;
    }
  });
  if (reversed) rows.reverse();

  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const href = (overrides: Record<string, string | undefined>) =>
    withQuery("/influencers/ranking", { sort, dir: reversed ? "asc" : undefined, worked, us: usOnly ? "1" : undefined, tier: tier || undefined, min: minFollowers ? String(minFollowers) : undefined, q: q || undefined, ...overrides });
  const tiers = [...new Set(influencers.map((row) => row.amazonTier?.toLowerCase()).filter((value): value is string => Boolean(value)))].sort((a, b) => tierRank(a) - tierRank(b));

  return (
    <>
      <PageHeader title="Creator ranking" meta={`${rows.length} creators · ${SORTS[sort].toLowerCase()}${reversed ? ", reversed" : ""}`}>
        <Button asChild variant="outline">
          <Link href="/influencers/invite-back">
            <UserPlus strokeWidth={2.4} />
            Invite back
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link href="/influencers">
            <Users strokeWidth={2.4} />
            All creators
          </Link>
        </Button>
      </PageHeader>
      <ReportStatus statuses={statuses} />

      <div className="mb-6 grid gap-3">
        <nav aria-label="Sort" className="flex flex-wrap items-center gap-1.5">
          {SORT_KEYS.map((key) => (
            <Link key={key} href={href({ sort: key, page: undefined })} className="chip" aria-current={sort === key ? "true" : undefined}>
              {SORTS[key]}
            </Link>
          ))}
          <span className="mx-1 text-muted-foreground">·</span>
          <Link href={href({ dir: reversed ? undefined : "asc", page: undefined })} className="chip" aria-current={reversed ? "true" : undefined} title="Oldest or smallest first">
            {reversed ? "↑ Reverse order" : "↓ Reverse order"}
          </Link>
        </nav>
        <div className="flex flex-wrap items-center gap-1.5">
          {WORKED_KEYS.map((key) => (
            <Link key={key} href={href({ worked: key, page: undefined })} className="chip" aria-current={worked === key ? "true" : undefined}>
              {WORKED[key]}
            </Link>
          ))}
          <span className="mx-1 text-muted-foreground">·</span>
          <Link href={href({ us: usOnly ? undefined : "1", page: undefined })} className="chip" aria-current={usOnly ? "true" : undefined}>
            US based
          </Link>
          {tiers.length > 0 ? <span className="mx-1 text-muted-foreground">·</span> : null}
          {tiers.map((value) => (
            <Link key={value} href={href({ tier: tier === value ? undefined : value, page: undefined })} className="chip capitalize" aria-current={tier === value ? "true" : undefined}>
              Amazon {value}
            </Link>
          ))}
        </div>
        <form method="get" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="sort" value={sort} />
          {reversed ? <input type="hidden" name="dir" value="asc" /> : null}
          <input type="hidden" name="worked" value={worked} />
          {usOnly ? <input type="hidden" name="us" value="1" /> : null}
          {tier ? <input type="hidden" name="tier" value={tier} /> : null}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Search name, handle or bio
            <Input name="q" type="search" defaultValue={q} className="h-9 w-64 max-md:h-11" />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            Followers at least
            <Input name="min" type="number" min={0} step={1000} defaultValue={minFollowers || ""} className="h-9 w-32 max-md:h-11" />
          </label>
          <Button type="submit" size="sm" variant="outline">
            Apply
          </Button>
        </form>
      </div>

      <Table className="[&_th]:leading-snug [&_th]:tracking-[0.03em] [&_th]:whitespace-normal">
        <TableHeader>
          <TableRow>
            <TableHead>#</TableHead>
            <TableHead>Creator</TableHead>
            <TableHead className="text-right">Followers</TableHead>
            <TableHead className="text-right">Engagement</TableHead>
            <TableHead className="text-right">Gifts</TableHead>
            <TableHead className="text-right">Content</TableHead>
            <TableHead className="text-right">Content rate</TableHead>
            <TableHead>Last worked with</TableHead>
            <TableHead>Rachna says</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.length === 0 ? (
            <EmptyRow colSpan={9}>No creators match these filters.</EmptyRow>
          ) : (
            shown.map((row, index) => (
              <TableRow key={row.id}>
                <TableCell className="text-muted-foreground tabular-nums">{(page - 1) * PAGE_SIZE + index + 1}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-2.5">
                    <Avatar name={row.name} />
                    <div className="min-w-0">
                      <CreatorName id={row.id} name={row.name} className="font-bold text-foreground hover:text-primary-text" />
                      <ProfileLinks profiles={row.profiles} inline />
                      {row.location ? <div className="text-xs font-medium text-muted-foreground">{row.location}</div> : null}
                      {row.linkOrders > 0 || row.linkSales > 0 ? (
                        <div className="text-xs font-semibold text-primary-text">
                          Our links: {row.linkOrders} {row.linkOrders === 1 ? "order" : "orders"} · {formatDollars(row.linkSales)}
                        </div>
                      ) : null}
                      {row.tier ? (
                        <div className="text-xs font-semibold text-foreground">
                          Amazon <span className="capitalize">{row.tier}</span>
                          {row.gmv !== null ? <span className="font-medium text-muted-foreground"> · ${row.gmv.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo</span> : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">{row.followers ? formatCount(row.followers) : ""}</TableCell>
                <TableCell className="text-right tabular-nums">{row.engagement ? `${row.engagement.toFixed(1)}%` : ""}</TableCell>
                <TableCell className="text-right tabular-nums">{row.gifts || ""}</TableCell>
                <TableCell className="text-right tabular-nums" title={row.content > row.posts ? `${row.content} delivered, ${row.posts} post links on file` : undefined}>
                  {row.content || ""}
                </TableCell>
                <TableCell className="text-right tabular-nums">{row.rate === null ? "" : `${row.rate}%`}</TableCell>
                <TableCell className="text-muted-foreground">
                  <div>{formatDay(row.lastCollaboration) || "Not yet"}</div>
                  <div className="text-xs">Added {formatDay(row.added)}</div>
                </TableCell>
                <TableCell className="whitespace-normal">
                  {/* The longest verdicts ("Took the gift, no post") wrap to two lines rather than widen the table. */}
                  <span title={row.record?.text}>
                    <Pill tone={GRADES[row.grade].tone} className="h-auto max-w-[9.5rem] rounded-lg py-1 leading-tight whitespace-normal">
                      {GRADES[row.grade].label}
                    </Pill>
                  </span>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>

      {lastPage > 1 ? (
        <div className="mt-4 flex items-center justify-between">
          <span className="text-muted-foreground">
            Page {page} of {lastPage}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Button asChild size="sm" variant="outline">
                <Link href={href({ page: String(page - 1) })}>Previous</Link>
              </Button>
            ) : null}
            {page < lastPage ? (
              <Button asChild size="sm" variant="outline">
                <Link href={href({ page: String(page + 1) })}>Next</Link>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
