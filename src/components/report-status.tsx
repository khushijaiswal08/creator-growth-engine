import Link from "next/link";
import { Pill } from "@/components/status-pill";
import { formatCalendarDay, formatDay } from "@/lib/format";
import { type BrandDataStatus, tagCoverage } from "@/lib/report-status";

/** The sentence shown in place of Amazon figures when a brand has no Attribution upload, so nobody reads a $0 as "no sales". */
export const NO_ATTRIBUTION_TEXT =
  "No Amazon Attribution report uploaded yet. Each creator needs a tracking tag made in Amazon Attribution (Amazon Ads console), then the report is uploaded here";

// Business Report months are stored as plain dates (the first day at midnight UTC), so they are read in UTC.
const monthOf = (date: Date) => date.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

/** The empty state for one brand's Amazon figures. */
export function NoAttributionNote({ brandName, className }: { brandName?: string; className?: string }) {
  return (
    <div className={className ?? "card p-4 text-sm text-muted-foreground"}>
      {brandName ? <span className="font-bold text-foreground">{brandName}: </span> : null}
      {NO_ATTRIBUTION_TEXT}.{" "}
      <Link href="/reports/amazon" className="link">
        Upload on Amazon sales
      </Link>
    </div>
  );
}

/**
 * The empty state for one brand's Amazon figures when files were uploaded but none covers the chosen period:
 * the sales are unknown, not $0. `latest` is the newest upload, to say which days it does cover.
 */
export function NotCoveredNote({ brandName, latest, className }: { brandName?: string; latest: BrandDataStatus["attribution"]; className?: string }) {
  return (
    <div className={className ?? "card p-4 text-sm text-muted-foreground"}>
      {brandName ? <span className="font-bold text-foreground">{brandName}: </span> : null}
      No Amazon Attribution report covers this period yet, so its sales from creator links are not known (they are not $0).
      {latest ? ` The latest one uploaded covers ${formatCalendarDay(latest.periodStart)} to ${formatCalendarDay(latest.periodEnd)}.` : ""}{" "}
      <Link href="/reports/amazon" className="link">
        Upload on Amazon sales
      </Link>
    </div>
  );
}

/**
 * A short strip under the report tabs: per brand, which Amazon files the
 * figures come from, how many gifted creators have a tracking tag, ad groups
 * the last upload could not match, and creators who posted with no tag yet.
 */
export function ReportStatus({ statuses }: { statuses: BrandDataStatus[] }) {
  if (statuses.length === 0) return null;
  const named = statuses.length > 1;
  return (
    <section aria-label="What these reports are built from" className="mb-5 grid gap-2">
      {statuses.map((status) => {
        const coverage = tagCoverage(status);
        const more = status.needsTagCount - status.needsTag.length;
        return (
          <div key={status.brandId} className="card grid gap-2 px-4 py-3 text-[13px]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              {named ? <span className="font-bold">{status.brandName}</span> : null}
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">Attribution report:</span>
                {status.attribution ? (
                  <span className="font-semibold" title={`Uploaded ${formatDay(status.attribution.uploadedAt)}`}>
                    {formatCalendarDay(status.attribution.periodStart)} to {formatCalendarDay(status.attribution.periodEnd)}
                  </span>
                ) : (
                  <Pill tone="warning">never</Pill>
                )}
              </span>
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">Business Report:</span>
                {status.business ? (
                  <span className="font-semibold" title={`Uploaded ${formatDay(status.business.uploadedAt)}`}>
                    {monthOf(status.business.month)}
                  </span>
                ) : (
                  <Pill tone="warning">never</Pill>
                )}
              </span>
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">Tracking tags:</span>
                {coverage ? (
                  <span className="font-semibold">
                    {coverage.tagged} of {coverage.of} {coverage.of === 1 ? "creator" : "creators"} with a delivered gift
                  </span>
                ) : (
                  <span className="font-semibold">no gifts delivered yet</span>
                )}
              </span>
            </div>
            {status.unmatchedAdGroups.length > 0 ? (
              <p className="text-warning-text">
                <span className="font-semibold">Not matched to a creator in the last Attribution uploads:</span> {status.unmatchedAdGroups.slice(0, 10).join(", ")}
                {status.unmatchedAdGroups.length > 10 ? ` and ${status.unmatchedAdGroups.length - 10} more` : ""}.{" "}
                <Link href={`/reports/amazon#unmatched-${status.brandId}`} className="link">
                  Link each to a creator, or mark it Not a creator
                </Link>
                .
              </p>
            ) : null}
            {status.needsTag.length > 0 ? (
              <p>
                <span className="font-semibold">Make a tag:</span> <span className="text-muted-foreground">posted, but no tracking tag yet:</span>{" "}
                {status.needsTag.map((creator, index) => (
                  <span key={creator.id}>
                    {index > 0 ? ", " : ""}
                    <Link href={`/influencers/${creator.id}`} className="link">
                      {creator.name}
                    </Link>
                  </span>
                ))}
                {more > 0 ? ` and ${more} more` : ""}
              </p>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
