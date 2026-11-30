import type { Prisma } from "@prisma/client";
import { Plus, Search, Trophy, Upload, UserPlus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader, Panel } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import { creatorFiguresFor } from "@/lib/creator-figures";
import { creatorSearchWhere } from "@/lib/creator-search";
import { db } from "@/lib/db";
import { formatCents } from "@/lib/format";
import { withQuery } from "@/lib/query-string";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Creators" };

const PAGE_SIZE = 100;

export default async function InfluencersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; archived?: string; page?: string }>;
}) {
  const view = viewed(await requireUser());

  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const showArchived = params.archived === "1";
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);

  const where: Prisma.InfluencerWhereInput = {
    // Only people who are in a campaign of this person's brand (everyone, for someone looking at both).
    ...view.influencers,
    archived: showArchived,
    ...(q ? creatorSearchWhere(q) : {}),
  };

  const [influencers, total] = await Promise.all([
    db.influencer.findMany({
      where,
      orderBy: { name: "asc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      // Only the columns the table shows: a profile's bio and recent captions are large and unused here.
      select: {
        id: true,
        name: true,
        email: true,
        profiles: { orderBy: { platform: "asc" }, select: { id: true, platform: true, handle: true, followers: true } },
        // Counts the campaigns this person can see, not the other brand's.
        _count: { select: { campaigns: { where: view.creators } } },
      },
    }),
    db.influencer.count({ where }),
  ]);
  // The creator card's figures for this page of rows, counted the same way.
  const figures = await creatorFiguresFor(
    influencers.map((influencer) => influencer.id),
    view,
  );
  const none = <span className="text-faint">–</span>;
  const whole = (value: number | null | undefined) => (value === null || value === undefined ? none : value.toLocaleString("en-US"));
  const money = (value: number | null | undefined) => (value === null || value === undefined ? none : formatCents(value));

  const pageHref = (target: number) => withQuery("/influencers", { q, archived: showArchived ? "1" : undefined, page: target > 1 ? String(target) : undefined });
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <>
      <PageHeader title="Creators" meta={`${total} ${showArchived ? "archived" : "active"}`}>
        <Button asChild variant="outline">
          <Link href="/import">
            <Upload strokeWidth={2.4} />
            Import CSV
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link id="creators-ranking" href="/influencers/ranking">
            <Trophy strokeWidth={2.4} />
            Ranking
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link id="creators-invite-back" href="/influencers/invite-back">
            <UserPlus strokeWidth={2.4} />
            Invite back
          </Link>
        </Button>
        <Button asChild variant="action">
          <Link href="/influencers/new">
            <Plus strokeWidth={2.6} />
            Add creator
          </Link>
        </Button>
      </PageHeader>

      <Panel>
        <form id="creators-search" method="get" className="flex flex-wrap items-center gap-3 border-b px-5 py-3">
          <label htmlFor="q" className="sr-only">
            Search creators
          </label>
          <div className="relative w-full max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-faint" strokeWidth={2.4} />
            <Input id="q" name="q" type="search" defaultValue={q} placeholder="Search name, handle, email or location" className="h-10 pl-10" />
          </div>
          <label className="flex items-center gap-2 text-sm font-semibold text-accent-text">
            <input type="checkbox" name="archived" value="1" defaultChecked={showArchived} className="size-4 accent-primary" />
            Archived
          </label>
          <Button type="submit" variant="outline" className="h-10">
            Search
          </Button>
        </form>

        <Table id="creators-table">
          <TableHeader>
            <TableRow>
              {/* The name stays in view while the wide table scrolls sideways. */}
              <TableHead className="sticky left-0 z-[1]">Name</TableHead>
              <TableHead>Profiles</TableHead>
              <TableHead className="text-right">Campaigns</TableHead>
              <TableHead className="text-right">Gifts</TableHead>
              <TableHead className="text-right">Gift value</TableHead>
              <TableHead className="text-right">Content</TableHead>
              <TableHead className="text-right">Views</TableHead>
              <TableHead className="text-right">Clicks</TableHead>
              <TableHead className="text-right">Orders</TableHead>
              <TableHead className="text-right">Sales</TableHead>
              {/* Only on wide screens, so the table fits a laptop without hiding columns off the edge (30 Nov 2026). */}
              <TableHead className="max-2xl:hidden">Email</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {influencers.length === 0 ? (
              <EmptyRow colSpan={11}>
                {q ? "No creators match that search." : "No creators yet. Add one, or use the import."}
              </EmptyRow>
            ) : (
              influencers.map((influencer) => {
                const figure = figures.get(influencer.id);
                return (
                  <TableRow key={influencer.id} className="group/row">
                    <TableCell className="sticky left-0 z-[1] bg-surface group-hover/row:bg-[#fbfbfc] dark:group-hover/row:bg-surface-2">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={influencer.name} />
                        <CreatorName id={influencer.id} name={influencer.name} className="font-bold text-foreground hover:text-primary-text" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <ProfileLinks profiles={influencer.profiles} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{influencer._count.campaigns}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.gifts ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{money(figure?.giftValueUsd)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.content ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.views)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.clicks)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.orders)}</TableCell>
                    <TableCell className="text-right font-semibold tabular-nums">{money(figure?.salesUsd)}</TableCell>
                    <TableCell className="text-muted-foreground max-2xl:hidden">{influencer.email}</TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>

        {lastPage > 1 ? (
          <div className="flex items-center justify-between border-t px-5 py-3">
            <span className="text-sm font-medium text-muted-foreground">
              Page {page} of {lastPage}
            </span>
            <div className="flex gap-2">
              {page > 1 ? (
                <Button asChild size="sm" variant="outline">
                  <Link href={pageHref(page - 1)}>Previous</Link>
                </Button>
              ) : null}
              {page < lastPage ? (
                <Button asChild size="sm" variant="outline">
                  <Link href={pageHref(page + 1)}>Next</Link>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Panel>
    </>
  );
}
