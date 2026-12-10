import { withBase } from "@/lib/base-path";
import { Download } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { EmptyRow, PageHeader, Panel } from "@/components/panel";
import { ReportTabs } from "@/components/report-tabs";
import { Pill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { openCampaignIn } from "@/lib/due";
import { formatDay, plural } from "@/lib/format";
import { OUTREACH_WEEKS, replyRate, type UploadLinkState, waitingForContent, weeklyStats } from "@/lib/outreach-stats";
import { amazonShown } from "@/lib/brands";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Outreach report" };

/**
 * By person and by week for the last eight weeks: messages, creators messaged,
 * replies, reply rate, follow-ups, agreed, shipped, posted. One campaign or the whole brand. The CSV at
 * /reports/outreach/export has the same rows.
 *
 * Below it, "Waiting for content": per person, the creators they own who have the gift and no post yet,
 * oldest first. Each name opens the creator, where the Message button is; this list sends nothing.
 * Today's "N overdue" badge links here (#waiting).
 */
export default async function OutreachReportPage({ searchParams }: { searchParams: Promise<{ campaign?: string }> }) {
  const user = await requireUser();
  const view = viewed(user);
  const campaigns = await db.campaign.findMany({ where: openCampaignIn(view), orderBy: { name: "asc" }, select: { id: true, name: true } });
  const asked = (await searchParams).campaign;
  const chosen = campaigns.find((campaign) => campaign.id === asked) ?? null;
  const where = chosen ? { id: chosen.id } : view.campaigns;
  const [weeks, waiting] = await Promise.all([weeklyStats(where, OUTREACH_WEEKS), waitingForContent(where)]);
  const anyone = weeks.some((week) => week.people.length > 0);

  return (
    <>
      <PageHeader title="Outreach report" meta={`Last ${OUTREACH_WEEKS} weeks, by person`}>
        <Button asChild variant="outline">
          <a href={withBase(`/reports/outreach/export${chosen ? `?campaign=${chosen.id}` : ""}`)}>
            <Download strokeWidth={2.4} />
            Export CSV
          </a>
        </Button>
      </PageHeader>

      <ReportTabs current="outreach" amazon={amazonShown(view.brandId)} />

      <nav aria-label="Campaign" className="mb-6 flex flex-wrap gap-1.5">
        <Link href="/reports/outreach" className="chip" aria-current={chosen === null ? "true" : undefined}>
          All campaigns
        </Link>
        {campaigns.map((campaign) => (
          <Link key={campaign.id} href={`/reports/outreach?campaign=${campaign.id}`} className="chip" aria-current={chosen?.id === campaign.id ? "true" : undefined}>
            {campaign.name}
          </Link>
        ))}
      </nav>

      <Panel plain title="Week by week">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Week</TableHead>
              <TableHead>Person</TableHead>
              <TableHead className="text-right">Messages</TableHead>
              <TableHead className="text-right">Creators</TableHead>
              <TableHead className="text-right">Replies</TableHead>
              <TableHead className="text-right" title="Replies divided by the creators each person messaged">
                Reply rate
              </TableHead>
              <TableHead className="text-right">Follow-ups</TableHead>
              <TableHead className="text-right">Agreed</TableHead>
              <TableHead className="text-right">Shipped</TableHead>
              <TableHead className="text-right">Posted</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!anyone ? (
              <EmptyRow colSpan={10}>No messages logged in the last {OUTREACH_WEEKS} weeks. Each message logged with the Message button counts here.</EmptyRow>
            ) : (
              weeks.flatMap((week) =>
                (week.people.length === 0 ? [null] : week.people).map((person, index) => {
                  const rate = person ? replyRate(person) : null;
                  return (
                    <TableRow key={`${week.weekStart.toISOString()}-${person?.userId ?? "none"}`}>
                      <TableCell className="text-muted-foreground">{index === 0 ? formatDay(week.weekStart) : ""}</TableCell>
                      <TableCell>{person ? person.name : <span className="text-muted-foreground">Nobody</span>}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.messages ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.creators ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.replies ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{rate === null ? "" : `${rate}%`}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.followUps ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.agreed ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.shipped ?? 0}</TableCell>
                      <TableCell className="text-right tabular-nums">{person?.posted ?? 0}</TableCell>
                    </TableRow>
                  );
                }),
              )
            )}
          </TableBody>
        </Table>
      </Panel>

      <section id="waiting" className="mt-8 scroll-mt-24" aria-labelledby="waiting-title">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
          <h2 id="waiting-title">Waiting for content</h2>
          <p className="text-xs text-muted-foreground">
            {waiting.total > 0 ? `${plural(waiting.total, "creator")} with the gift and no post yet, oldest first` : null}
          </p>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">
          Creators each person owns who were sent a gift and have no post recorded. Open a name to chase them with the Message button; nothing here sends anything. A post added on the creator&apos;s page takes them off this list.
        </p>
        {waiting.total === 0 ? (
          <p className="card p-5 text-sm text-muted-foreground">Nobody is waiting: every creator who was sent a gift{chosen ? " in this campaign" : ""} has a post recorded, or no gift has shipped yet.</p>
        ) : (
          <div className="grid gap-6">
            {waiting.groups.map((group) => (
              <div key={group.ownerId ?? "nobody"} id={group.ownerId ? `waiting-${group.ownerId}` : "waiting-nobody"}>
                <h3 className="mb-2 flex items-center gap-2 text-sm font-bold">
                  {group.name}
                  <span className="count-pill">{group.rows.length}</span>
                </h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Creator</TableHead>
                      <TableHead className="text-right">Days since the gift</TableHead>
                      <TableHead>Content due</TableHead>
                      <TableHead className="text-right" title="Follow-up messages counted for this creator so far">
                        Follow-ups
                      </TableHead>
                      <TableHead>Upload link</TableHead>
                      <TableHead>Gifted</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {group.rows.map((row) => (
                      <TableRow key={row.campaignCreatorId}>
                        <TableCell className="min-w-[160px]">
                          <Link href={`/influencers/${row.influencerId}`} className="font-semibold hover:text-primary-text">
                            {row.name}
                          </Link>
                          <span className="block text-xs text-muted-foreground">{row.campaignName}</span>
                          {row.closedNoContent ? (
                            <Pill tone="neutral" className="mt-1">
                              Closed as No content
                            </Pill>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.daysSince}
                          <span className="block text-xs text-muted-foreground">{row.deliveryConfirmed ? `arrived ${formatDay(row.arrivedAt)}` : `shipped ${formatDay(row.arrivedAt)}, delivery not confirmed`}</span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {row.contentDueAt ? formatDay(row.contentDueAt) : <span className="text-muted-foreground">not set</span>}
                          {row.overdue && !row.closedNoContent ? (
                            <Pill tone="danger" className="ml-1.5">
                              overdue
                            </Pill>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{row.followUpsSent}</TableCell>
                        <TableCell>
                          <Pill tone={LINK_TONES[row.linkState]}>{row.linkState}</Pill>
                        </TableCell>
                        <TableCell className="min-w-[180px] text-xs">{row.products.length > 0 ? row.products.join(", ") : <span className="text-muted-foreground">no product on file</span>}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ))}
            {waiting.capped ? <p className="text-xs text-muted-foreground">Showing the {waiting.total} creators who have waited longest. Pick a campaign above to see the rest.</p> : null}
          </div>
        )}
      </section>
    </>
  );
}

/** Opened and nothing sent is the one to chase; files received means content came in by upload, only the post link is missing. */
const LINK_TONES: Record<UploadLinkState, "neutral" | "warning" | "info" | "success"> = {
  "not sent": "neutral",
  "sent, not opened": "info",
  "opened, nothing sent": "warning",
  "files received, no post link": "success",
};
