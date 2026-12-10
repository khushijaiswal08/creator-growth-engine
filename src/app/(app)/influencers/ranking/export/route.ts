import { brandsIn, viewed } from "@/lib/brand-scope";
import { brandShortName, brandsLabel } from "@/lib/brands";
import { GRADES } from "@/lib/creator-card";
import { csvLine, csvResponse } from "@/lib/csv-out";
import { dayValueInZone } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { amazonFiltersShown, type BrandMoney, filterChips, loadRanking, rankingParams, SORTS, sortOrderWords, withoutAmazonFilters } from "@/lib/ranking";
import { requireUser } from "@/lib/session";

const money = (value: number | null) => (value === null ? "" : value.toFixed(2));

/**
 * The Creator ranking as CSV: the same creators, filters, period and order as the page (every page of it).
 * It reads only what this person's view shows (viewed), like the page. The second line lists the filters on. Money columns come once per
 * brand in view, so the two seller accounts are never added together. No street addresses and no email addresses.
 */
export async function GET(request: Request) {
  const view = viewed(await requireUser());
  const search = new URL(request.url).searchParams;
  // The same rule as the page: Ridhi's view ignores the Amazon filters.
  const asked = rankingParams(Object.fromEntries(search.entries()));
  const choice = amazonFiltersShown(view) ? asked : withoutAmazonFilters(asked);
  const { rows, period, owners, campaigns } = await loadRanking(view, choice);
  const brands = brandsIn(view);
  const named = brands.length > 1;
  const head = (text: string, brandId: string) => (named ? `${brandShortName(brandId)}: ${text}` : text);

  const span = period.range ? `${period.label}, ${dayValueInZone(period.range.from)} to ${dayValueInZone(new Date(period.range.to.getTime() - 1))}` : period.label;
  const order = sortOrderWords(choice.sort);
  // The same plain words as the chips on the page; the period is already on the first line.
  const filters = filterChips(choice, { owners, campaigns }).filter((chip) => chip.without.period === choice.period).map((chip) => chip.label);
  const lines = [csvLine([`Creator ranking, ${brandsLabel(view.brandId, "all brands")}, sorted by ${SORTS[choice.sort]} (${choice.reversed ? order.reversedShort : order.normalShort}), ${span}`])];
  lines.push(csvLine([`Filters: ${filters.length > 0 ? filters.join("; ") : "none"}`]));
  lines.push(csvLine([`Gifts, gift value, content and link figures count this period; content rate and Rachna's verdict are all time. Gift value: ${GIFT_VALUE_LABEL}.`]), "");
  lines.push(
    csvLine([
      "Rank",
      "Creator",
      "Handles",
      "Location",
      "Followers",
      "Engagement (%)",
      "Gifts",
      ...brands.flatMap((brand) => [
        head("Gift value ($)", brand.id),
        head("Orders from our links", brand.id),
        head("Sales from our links ($)", brand.id),
        head("Sales per $ gifted", brand.id),
      ]),
      "Content",
      "Content rate (%)",
      "Amazon tier",
      "Creator's own Amazon sales per month ($)",
      "Amazon tier and sales as of",
      "Last worked with",
      "Added",
      "Rachna says",
    ]),
  );
  rows.forEach((row, index) => {
    const byBrand = new Map<string, BrandMoney>(row.money.map((entry) => [entry.brandId, entry]));
    lines.push(
      csvLine([
        index + 1,
        row.name,
        row.profiles.map((profile) => `${profile.platform}: ${profile.handle}`).join("; "),
        row.location ?? "",
        row.followers || "",
        row.engagement ? row.engagement.toFixed(1) : "",
        row.gifts,
        ...brands.flatMap((brand) => {
          const entry = byBrand.get(brand.id);
          if (!entry) return ["", "", "", ""];
          return [money(entry.giftUsd), entry.tracked ? entry.orders : "", entry.tracked ? money(entry.salesUsd) : "", entry.perDollar ?? ""];
        }),
        row.content,
        row.rate ?? "",
        row.tier ?? "",
        row.gmv === null ? "" : row.gmv.toFixed(0),
        row.gmvAsOf ? row.gmvAsOf.toISOString().slice(0, 10) : "",
        row.lastCollaboration ? dayValueInZone(row.lastCollaboration) : "",
        dayValueInZone(row.added),
        GRADES[row.grade].label,
      ]),
    );
  });

  return csvResponse(lines, `creator-ranking-${view.brandId ?? "all-brands"}-${period.key}.csv`);
}
