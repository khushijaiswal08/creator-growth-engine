import { withBase } from "@/lib/base-path";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dayValueInZone } from "@/lib/format";
import { type Period, PERIOD_KEYS, PERIOD_LABELS } from "@/lib/report-period";
import { withQuery } from "@/lib/query-string";

/**
 * The period chips every report shares (this week … last quarter) and the custom From/To dates.
 * `keep` holds the page's other choices (a campaign, say) so picking a period keeps them.
 * Anything passed as children sits at the end of the row (the campaign picker on Performance).
 */
export function PeriodPicker({
  path,
  period,
  from,
  to,
  keep = {},
  children,
}: {
  path: string;
  period: Period;
  from?: string;
  to?: string;
  keep?: Record<string, string | undefined>;
  children?: React.ReactNode;
}) {
  return (
    <div id="report-periods" className="mb-5 flex flex-wrap items-center gap-2">
      {PERIOD_KEYS.filter((key) => key !== "custom").map((key) => (
        <Link key={key} href={withQuery(path, { ...keep, period: key })} className="chip" aria-current={period.key === key ? "true" : undefined}>
          {PERIOD_LABELS[key]}
        </Link>
      ))}
      <span className="mx-1 text-xs text-muted-foreground">or</span>
      <form method="get" action={withBase(path)} className="flex flex-wrap items-center gap-2">
        <input type="hidden" name="period" value="custom" />
        {Object.entries(keep).map(([name, value]) => (value ? <input key={name} type="hidden" name={name} value={value} /> : null))}
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          From
          <Input name="from" type="date" defaultValue={from ?? dayValueInZone(period.from)} className="h-8 w-36 max-md:h-10" />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          To
          <Input name="to" type="date" defaultValue={to ?? dayValueInZone(new Date(period.to.getTime() - 1))} className="h-8 w-36 max-md:h-10" />
        </label>
        <Button type="submit" size="sm" variant="outline">
          Apply
        </Button>
      </form>
      {children}
    </div>
  );
}
