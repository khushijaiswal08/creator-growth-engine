import { featuredOutcome, OUTCOME_WORDS, parseProductLine, resolveShortLink, type AsinMatch } from "@/lib/campaign-messages";
import { db } from "@/lib/db";

/** Most lines read from one paste, so a huge paste cannot keep the server busy. */
export const MAX_PASTED_LINES = 60;

export type ProductLineReport = { line: string; text: string; tone: "ok" | "warn" | "bad" };

/** The pasted text as lines, blanks left out. */
export function pastedLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * The products behind pasted Amazon links or ASINs (5 Dec 2026), added after `current` for a campaign of
 * `brandId`, and what happened to each line. Used by the Products & messages tab and, since 8 Dec 2026, by
 * the New campaign form. Short links are followed one hop at a time, only through Amazon's own addresses.
 */
export async function resolvePastedProducts(lines: string[], brandId: string, current: readonly string[]): Promise<{ next: string[]; report: ProductLineReport[] }> {
  const parsed = await Promise.all(
    lines.map(async (line) => {
      const result = parseProductLine(line);
      if (result.kind === "asin") return { line, asin: result.asin };
      if (result.kind === "short") return { line, asin: await resolveShortLink(result.url), short: true };
      return { line, asin: null };
    }),
  );
  const asins = [...new Set(parsed.map((item) => item.asin).filter((asin): asin is string => Boolean(asin)))];
  // Every brand is searched so "belongs to another brand" can be said; only the brand id and flags are read.
  const found = asins.length
    ? await db.product.findMany({ where: { asin: { in: asins } }, select: { id: true, asin: true, brandId: true, archived: true, giftable: true, stock: true } })
    : [];
  const byAsin = new Map<string, AsinMatch[]>();
  for (const product of found) {
    if (!product.asin) continue;
    byAsin.set(product.asin, [...(byAsin.get(product.asin) ?? []), product]);
  }

  const next = [...current];
  const report: ProductLineReport[] = [];
  for (const item of parsed) {
    if (!item.asin) {
      report.push({ line: item.line, tone: "bad", text: "short" in item ? "Could not open this short link. Paste the full Amazon link instead." : "Not an Amazon product link or ASIN." });
      continue;
    }
    const outcome = featuredOutcome(byAsin.get(item.asin) ?? [], brandId, next);
    if (outcome.add) {
      next.push(outcome.id);
      report.push({ line: item.line, tone: outcome.note === "added" ? "ok" : "warn", text: OUTCOME_WORDS[outcome.note] });
    } else {
      report.push({ line: item.line, tone: outcome.reason === "already" ? "warn" : "bad", text: OUTCOME_WORDS[outcome.reason] });
    }
  }
  return { next, report };
}
