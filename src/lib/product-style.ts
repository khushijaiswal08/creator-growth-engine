/**
 * The type of a product within its kind (28 Nov 2026), for the creator's product page: a long list of
 * tablecloths becomes "Rectangle & Square", "Round", "Ruffle"... first, then the colours of that type.
 * Read from the listing's full name, where Amazon listings already say it ("...Block Print Ruffle
 * Rectangle Tablecloth 60x90 Inch"). Nothing is stored: a better rule simply shows on the next visit.
 *
 * 5 Dec 2026 (Aditi): tablecloths, pillow covers, placemats and napkins use the same groups as the Cotton
 * Print Club website menu (Rectangle & Square / Round / Ruffle / Mahjong Tablecloths; Ruffle / Boho /
 * Piping / Bed Pillow Covers, Ruffle / Piping Sham Covers; Embroidered Round / Rectangle Placemats;
 * Cotton / Embroidered Napkins). The same rules apply to all brands: Ridhi names use the same words.
 * Other kinds keep the finish words (Ruffle, Piping, Scallop...) or Classic.
 */

// "Ruffle", "Ruffled", "Ruffles", "Frill(s)".
const RUFFLE = /\bruffle[sd]?\b|\bfrill/i;
const PIPING = /\bpiping\b|\bpiped\b/i;
const SCALLOP = /\bscallop/i;
// Not the marketing phrases "Year Round" or "All-Round".
const ROUND = /(?<!year[\s-]|all[\s-])\bround\b|\boval\b/i;
const NOT_ROUND = /\brect|\bsquare\b|\boblong\b/i;
const EMBROIDERED = /\bembroider/i;

/** Finishes for the other kinds, in the order they are looked for (the first one found names the type). */
const FINISHES: { pattern: RegExp; label: string }[] = [
  { pattern: RUFFLE, label: "Ruffle" },
  { pattern: PIPING, label: "Piping" },
  { pattern: SCALLOP, label: "Scallop" },
  { pattern: /\bpom[\s-]?poms?\b/i, label: "Pom Pom" },
  { pattern: /\btassel|\bfringe/i, label: "Tassel" },
  { pattern: /\blace\b/i, label: "Lace" },
  // Not "Stripe" or "Gingham": in the catalogue they are prints ("Ruby Red Stripe"), chosen with the colour.
  { pattern: /\bquilted\b/i, label: "Quilted" },
  { pattern: /\breversible\b/i, label: "Reversible" },
];

/** Shown when a name says nothing about the type (kinds other than the four the website menu splits). */
export const CLASSIC = "Classic";

/** Round or oval, by Amazon's size field first ("120 Inch (Round)", "60x90 (Rectangular)"), then the name. */
function isRound(name: string, size: string): boolean {
  if (ROUND.test(size)) return true;
  if (NOT_ROUND.test(size)) return false;
  return ROUND.test(name);
}

/** "20 x 54 Inch", '12" x 20"', "14X36": width and height, from the size field first, then the name. */
const DIMENSIONS = /(\d+(?:\.\d+)?)\s*(?:"|”|''|in(?:ch(?:es)?)?\.?)?\s*[x×]\s*(\d+(?:\.\d+)?)/i;
function isOblong(name: string, size: string): boolean {
  const found = DIMENSIONS.exec(size) ?? DIMENSIONS.exec(name);
  return found !== null && Number(found[1]) !== Number(found[2]);
}

/**
 * Digital printed tablecloths. Their Amazon names say "Printed" without "block" (e.g. "CPC Printed Rectangle
 * Tablecloth 100% Cotton ... 60x90 Inch"), while every block-printed one says "Block Print(ed)" or "Hand Print".
 * "Cotton Print Club" (the brand name) is not "printed".
 */
function isDigitalPrint(name: string): boolean {
  const plain = name.replace(/[\u2010-\u2015]/g, "-");
  if (/\bdigital/i.test(plain)) return true;
  // "block" anywhere (Block Print, Woodblock, Blockprint) means block printed.
  return /\bprinted\b/i.test(plain) && !/block|\bhand[\s-]*print|\bscreen[\s-]*print/i.test(plain);
}

function tableclothStyle(name: string, size: string): string {
  if (/\bmarble/i.test(name)) return "Marble";
  if (/\bmah[\s-]?jongg?\b/i.test(name)) return "Mahjong";
  if (isDigitalPrint(name)) return "Digital";
  // Any shape: the size step shows it.
  if (RUFFLE.test(name)) return "Ruffle";
  if (isRound(name, size)) return "Round";
  return "Rectangle & Square";
}

function pillowCoverStyle(name: string, size: string): string {
  if (/\bshams?\b/i.test(name)) {
    if (RUFFLE.test(name)) return "Ruffle Sham";
    if (PIPING.test(name)) return "Piping Sham";
    if (SCALLOP.test(name)) return "Scallop Sham";
    return "Sham";
  }
  if (PIPING.test(name)) return "Piping";
  if (SCALLOP.test(name)) return "Scallop";
  // The website's Bed Pillow Covers are the ruffled lumbar and long covers (12x20, 14x36, 20x54...).
  if (RUFFLE.test(name)) return isOblong(name, size) ? "Bed Pillow" : "Ruffle";
  return "Boho";
}

export function productStyle(kind: string, listingName: string | null | undefined, size?: string | null): string {
  const name = listingName ?? "";
  const sizeText = size ?? "";
  switch (kind) {
    case "Tablecloth":
      return tableclothStyle(name, sizeText);
    case "Pillow Cover":
      return pillowCoverStyle(name, sizeText);
    case "Placemats": {
      const shape = isRound(name, sizeText) ? "Round" : "Rectangle";
      return EMBROIDERED.test(name) ? `Embroidered ${shape}` : shape;
    }
    case "Napkins":
      return EMBROIDERED.test(name) ? "Embroidered" : "Cotton";
    default: {
      // A finish the kind already names is not a type: every "Reversible Quilt" is reversible.
      const kindWords = kind.toLowerCase();
      return FINISHES.find((rule) => !kindWords.includes(rule.label.toLowerCase()) && rule.pattern.test(name))?.label ?? CLASSIC;
    }
  }
}

/** The website menu's order within a kind; types not listed come after, the most prints first. */
const STYLE_ORDER: Record<string, string[]> = {
  Tablecloth: ["Rectangle & Square", "Round", "Ruffle", "Marble", "Digital", "Mahjong"],
  "Pillow Cover": ["Ruffle", "Boho", "Piping", "Bed Pillow", "Ruffle Sham", "Piping Sham", "Scallop", "Scallop Sham", "Sham"],
  Placemats: ["Embroidered Round", "Embroidered Rectangle", "Round", "Rectangle"],
  Napkins: ["Cotton", "Embroidered"],
};

/** Puts a kind's types in the website's order; other kinds (and types not in the list) by most prints. */
export function sortStyles<T extends { key: string; prints: number }>(kind: string, styles: T[]): T[] {
  const order = STYLE_ORDER[kind] ?? [];
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return [...styles].sort((a, b) => rank(a.key) - rank(b.key) || b.prints - a.prints);
}

/**
 * A type with its kind, as the website menu writes it: "Ruffle Pillow Covers", "Ruffle Sham Covers",
 * "Rectangle & Square Tablecloths", "Embroidered Round Placemats", "Cotton Napkins".
 */
export function styleHeading(kind: string, style: string): string {
  switch (kind) {
    case "Tablecloth":
      return `${style} Tablecloths`;
    case "Pillow Cover":
      return /\b(?:Sham|Pillow)$/.test(style) ? `${style} Covers` : `${style} Pillow Covers`;
    case "Placemats":
    case "Napkins":
      return `${style} ${kind}`;
    default:
      return `${style} ${pluralKind(kind)}`;
  }
}

/** "Tissue Box Cover" -> "Tissue Box Covers"; kinds already plural ("Coasters") stay as they are. */
export function pluralKind(kind: string): string {
  if (/s$/i.test(kind)) return kind;
  if (/(?:ch|sh|x)$/i.test(kind)) return `${kind}es`;
  return `${kind}s`;
}
