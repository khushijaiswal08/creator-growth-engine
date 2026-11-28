/**
 * The type of a product within its kind (28 Nov 2026), for the creator's product page: a long list of
 * tablecloths becomes "Rectangle", "Round", "Ruffle Rectangle"... first, then the colours of that type.
 * Read from the listing's full name, where Amazon listings already say it ("...Block Print Ruffle
 * Rectangle Tablecloth 60x90 Inch"). Nothing is stored: a better rule simply shows on the next visit.
 *
 * In the real catalogue (Nov 2026) the names carry, for tablecloths: rectangle, round, square, ruffle,
 * stripe, pom pom, scallop; for pillow covers: ruffle, scallop, stripe, gingham; for placemats: lace,
 * round, scallop.
 */

/** Finishes, in the order they are looked for (the first one found names the type). */
const FINISHES: { pattern: RegExp; label: string }[] = [
  { pattern: /\bruffled?\b|\bfrill/i, label: "Ruffle" },
  { pattern: /\bpiping\b|\bpiped\b/i, label: "Piping" },
  { pattern: /\bscallop/i, label: "Scallop" },
  { pattern: /\bpom[\s-]?poms?\b/i, label: "Pom Pom" },
  { pattern: /\btassel|\bfringe/i, label: "Tassel" },
  { pattern: /\blace\b/i, label: "Lace" },
  // Not "Stripe" or "Gingham": in the catalogue they are prints ("Ruby Red Stripe"), chosen with the colour.
  { pattern: /\bquilted\b/i, label: "Quilted" },
  { pattern: /\breversible\b/i, label: "Reversible" },
];

/** Shapes, only for the products where the shape tells them apart. */
const SHAPES: { pattern: RegExp; label: string }[] = [
  { pattern: /\bround\b/i, label: "Round" },
  { pattern: /\boval\b/i, label: "Oval" },
  { pattern: /\bsquare\b/i, label: "Square" },
  { pattern: /\brectang/i, label: "Rectangle" },
];
const SHAPED = new Set(["Tablecloth", "Placemats"]);

/** Shown when a name says nothing about the type. */
export const CLASSIC = "Classic";

/** Amazon's size field often says the shape when the name does not: "90 x 60 Inch (Rectangular)". */
const SIZE_SHAPES: { pattern: RegExp; label: string }[] = [
  { pattern: /\(round\)/i, label: "Round" },
  { pattern: /\(oval\)/i, label: "Oval" },
  { pattern: /\(square\)/i, label: "Square" },
  { pattern: /\(rectang/i, label: "Rectangle" },
];

export function productStyle(kind: string, listingName: string | null | undefined, size?: string | null): string {
  const name = listingName ?? "";
  const finish = FINISHES.find((rule) => rule.pattern.test(name))?.label ?? null;
  const shape = SHAPED.has(kind)
    ? (SHAPES.find((rule) => rule.pattern.test(name))?.label ?? SIZE_SHAPES.find((rule) => rule.pattern.test(size ?? ""))?.label ?? null)
    : null;
  return [finish, shape].filter(Boolean).join(" ") || CLASSIC;
}
