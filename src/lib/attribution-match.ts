/**
 * Plain helpers for Amazon Attribution names, safe to use in the browser: the
 * hint for names other creator tools made, the creator a name's prefix points
 * at, and which campaign a Products file's totals match. All of them only
 * suggest; a person always confirms.
 */

/** The plain hint for a name another creator tool made: Wayward's start "wyrd_", the other tool's "lv_". */
export function toolHint(name: string): string | null {
  const trimmed = name.trim().toLowerCase();
  if (trimmed.startsWith("wyrd_")) return "Made by another creator tool (Wayward): link it to the creator if you know who it is";
  if (trimmed.startsWith("lv_")) return "Made by another creator tool: link it to the creator if you know who it is";
  return null;
}

/** "Jane Doe- Ruffle Tablecloth" -> "Jane Doe": the part before the first "-", which the team uses for the creator's name. */
export function namePrefix(name: string): string | null {
  const at = name.indexOf("-");
  if (at <= 0) return null;
  const prefix = name.slice(0, at).trim();
  return prefix.length >= 2 ? prefix : null;
}

export type CreatorChoice = { campaignCreatorId: string; influencerId: string; name: string; handle: string | null; campaign: string };

/**
 * Creators a name's prefix points at: the whole name the same (case ignored), or, when the prefix is one
 * word, the one creator whose first name it is. A suggestion only: a person always confirms.
 */
export function suggestCreators(name: string, candidates: CreatorChoice[]): CreatorChoice[] {
  const prefix = namePrefix(name)?.toLowerCase();
  if (!prefix) return [];
  const full = candidates.filter((creator) => creator.name.trim().toLowerCase() === prefix);
  if (full.length > 0) return full;
  if (/\s/.test(prefix)) return [];
  const byFirst = candidates.filter((creator) => creator.name.trim().toLowerCase().split(/\s+/)[0] === prefix);
  // One person (possibly in several campaigns) is a suggestion; two different people are not.
  return new Set(byFirst.map((creator) => creator.influencerId)).size === 1 ? byFirst : [];
}

export type ProductFileOption = {
  name: string;
  /** Where the name comes from: a creator's saved link, or only the latest campaign-level upload. */
  creator: string | null;
  /** The name's own row in the latest campaign-level upload, or null when it was not in it. */
  purchases: number | null;
  productSales: number | null;
  /** The dates of that upload, to start the form with. */
  from: string | null;
  to: string | null;
};

/**
 * The option whose own purchases and sales equal a Products file's totals (to the cent), when exactly one does
 * and the file counted something; else null. Only a suggestion: the person confirms the choice.
 */
export function matchByTotals(options: Pick<ProductFileOption, "name" | "purchases" | "productSales">[], totals: { purchases: number; productSales: number }): string | null {
  if (totals.purchases === 0 && totals.productSales === 0) return null;
  const same = options.filter((option) => option.purchases === totals.purchases && option.productSales !== null && Math.round(option.productSales * 100) === Math.round(totals.productSales * 100));
  return same.length === 1 ? same[0].name : null;
}
