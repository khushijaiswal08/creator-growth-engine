import { CLASSIC, pluralKind } from "@/lib/product-style";

/**
 * The Ridhi Block Print website menu (8 Dec 2026, Khushi: the creator's selection link should offer the same
 * categories as ridhiblockprint.com, not only the product kinds). Each menu item is one of the website's
 * collections; which products are in it is read from the website itself (src/lib/website-collections.ts) and
 * matched to our products by SKU (or by print when only the size differs: printOfSku). Products the website does not list under any product-type item still get
 * one from their kind and type (fallbackCategory), so every offered product can be reached.
 *
 * Other brands keep the kind list (Tablecloth, Pillow Cover...) on their selection link.
 */
export type MenuItem = {
  /** Shown to the creator, as the website menu writes it. */
  label: string;
  /** The website collection (https://ridhiblockprint.com/collections/<handle>), or null when only a rule fills it. */
  handle: string | null;
  /** Seasonal items are extra ways in: they never stand in for a product-type item. */
  seasonal?: boolean;
};

export type MenuSection = { title: string; items: MenuItem[] };

export const WEBSITE_MENU_BRAND = "ridhi";
export const WEBSITE_ORIGIN = "https://ridhiblockprint.com";

/**
 * In the website's order. An item the website shows under two rooms (Scallop Curtains, Round Placemats,
 * Coasters) is listed once, where it first appears, so the creator's list has no repeats.
 */
export const RIDHI_MENU: readonly MenuSection[] = [
  {
    title: "Dining Room",
    items: [
      { label: "Rectangle Tablecloths", handle: "rectangle-tablecloths" },
      { label: "Ruffle Tablecloths", handle: "ruffle-tablecloth" },
      { label: "Scallop Tablecloths", handle: "piping-scallop-stripe-tablecloth" },
      { label: "Round Tablecloths", handle: "round-tablecloths" },
      { label: "Table Runners", handle: "table-runners" },
      { label: "Round Placemats", handle: "round-placemats" },
      { label: "Border Napkins", handle: "border-napkins" },
      { label: "Embroidered Napkins", handle: "embroidered-napkins" },
      { label: "Plain Napkins", handle: "plain-cotton-napkins" },
      { label: "Drink Coasters", handle: "cotton-coasters" },
    ],
  },
  {
    title: "Living Room",
    items: [
      { label: "Tree Skirts", handle: "tree-skirts" },
      { label: "Scallop Curtains", handle: "scallop-curtains" },
      { label: "Sofa Pillow Covers", handle: "all-pillow-covers" },
    ],
  },
  {
    title: "Bedroom",
    items: [
      { label: "Quilts", handle: "quilts" },
      { label: "Pillow Inserts", handle: "pillow-inserts" },
      { label: "Sham Covers", handle: "sham-covers" },
      { label: "Bed Pillow Covers", handle: "bed-pillow-covers" },
      { label: "Ruffle Pillow Covers", handle: "ruffle-pillow-covers" },
      { label: "Piping Pillow Covers", handle: "pillow-covers" },
    ],
  },
  {
    title: "Kitchen",
    items: [
      { label: "Napkins", handle: "napkins" },
      { label: "Embroidery Napkins", handle: "embroidery-napkins" },
      { label: "Kitchen Aprons", handle: "kitchen-aprons" },
      { label: "Tissue Box Covers", handle: "tissue-box-cover" },
      { label: "Ruffle Tissue Box Covers", handle: "ruffle-tissue-box-covers" },
      { label: "Kitchen Towels", handle: "kitchen-towels" },
      { label: "Dish Cloths", handle: "dish-cloths-1" },
    ],
  },
  {
    title: "Seasonal",
    items: [
      { label: "The Winter Collection", handle: "the-winter-collection", seasonal: true },
      { label: "The Spring Collection", handle: "the-spring-collection", seasonal: true },
      { label: "The Summer Collection", handle: "the-summer-collection", seasonal: true },
      { label: "The Fall Collection", handle: "the-fall-collection", seasonal: true },
      { label: "Christmas Collection", handle: "the-christmas-collection", seasonal: true },
      { label: "Wedding Collection", handle: "wedding-table-linens", seasonal: true },
      { label: "Fall Tablecloths", handle: "fall-tablecloth", seasonal: true },
      // The website's Mahjong page is not a collection: the listing names say it.
      { label: "Mahjong Tablecloths", handle: null, seasonal: true },
    ],
  },
  {
    title: "New Arrivals",
    items: [
      { label: "Tote Bags", handle: "tote-bags" },
      { label: "Toiletry Pouches", handle: "toiletry-pouch" },
      { label: "Cosmetic Bags", handle: "cosmetic-bag" },
      { label: "Photo Frames", handle: "photo-frames" },
      { label: "Stationery Items", handle: "stationery-items" },
      { label: "Chair Cushions", handle: "chair-cushions" },
      { label: "Bottle Covers", handle: "bottle-covers" },
      { label: "Christmas Ornaments", handle: "christmas-hanging-ornaments" },
      { label: "Shop All - New", handle: "shop-all-new", seasonal: true },
    ],
  },
];

/** Kinds the website menu has no item for get a "More" item of their own ("Bath Towels", "Lampshades"). */
export const MORE_SECTION = "More";

/** Every website collection the menu reads, once each. */
export const MENU_HANDLES: readonly string[] = [
  ...new Set(RIDHI_MENU.flatMap((section) => section.items.map((item) => item.handle)).filter((handle): handle is string => handle !== null)),
];

const MAHJONG_KEY = "rule:mahjong";

/** The value a menu item has on the selection link. */
export function menuKey(item: MenuItem): string {
  return item.handle ?? MAHJONG_KEY;
}

/**
 * The print part of a SKU whose last part is a size: "RTCRU165-6090" -> "RTCRU165", so a tablecloth size the
 * website does not sell still finds its print. Null when what is left names no print: in "R-BB-129" or
 * "RKT-72" the last part IS the print (what is left, "R-BB", would match every bottle cover), and in
 * "R-PF-4X6-72" what is left is a size.
 */
export function printOfSku(sku: string): string | null {
  const plain = sku.trim().toUpperCase();
  if (!plain.includes("-")) return null;
  const rest = plain.slice(0, plain.lastIndexOf("-"));
  return /[A-Z]{2,}\d+$/.test(rest) ? rest : null;
}

/** A website collection's SKUs, and the prints of those whose last part is a size. */
export type WebsiteCollectionSkus = { skus: ReadonlySet<string>; prints: ReadonlySet<string> };

export function collectionSkus(skus: readonly string[]): WebsiteCollectionSkus {
  const upper = skus.map((sku) => sku.trim().toUpperCase()).filter(Boolean);
  return { skus: new Set(upper), prints: new Set(upper.map(printOfSku).filter((print): print is string => print !== null)) };
}

/** The website lists this product: the same SKU, or the same print in another size. */
export function listedIn(sku: string, collection: WebsiteCollectionSkus | undefined): boolean {
  if (!collection) return false;
  const plain = sku.trim().toUpperCase();
  if (collection.skus.has(plain)) return true;
  const print = printOfSku(plain);
  return print !== null && collection.prints.has(print);
}

/**
 * The product-type menu item a product belongs to by its kind and type (src/lib/product-style.ts), for products
 * the website does not list under one. Null when the menu has no item for it.
 */
export function fallbackHandle(kind: string, style: string, listingName: string): string | null {
  switch (kind) {
    case "Tablecloth":
      if (/\bscallop/i.test(listingName)) return "piping-scallop-stripe-tablecloth";
      if (style === "Round") return "round-tablecloths";
      if (style === "Ruffle") return "ruffle-tablecloth";
      if (style === "Mahjong") return null;
      return "rectangle-tablecloths";
    case "Table Runner":
      return "table-runners";
    case "Placemats":
    case "Placemat":
      return /Round/.test(style) ? "round-placemats" : null;
    case "Napkins":
    case "Cloth Napkin":
      return style === "Embroidered" ? "embroidered-napkins" : "napkins";
    case "Coasters":
      return "cotton-coasters";
    case "Christmas Tree Skirt":
    case "Tree Skirt":
      return "tree-skirts";
    case "Curtain":
      return "scallop-curtains";
    case "Pillow Cover":
      if (/Sham/.test(style)) return "sham-covers";
      if (style === "Ruffle") return "ruffle-pillow-covers";
      if (style === "Bed Pillow") return "bed-pillow-covers";
      if (style === "Piping") return "pillow-covers";
      return "all-pillow-covers";
    case "Reversible Quilt":
      return "quilts";
    case "Pillow Insert":
      return "pillow-inserts";
    case "Apron":
      return "kitchen-aprons";
    case "Tissue Box Cover":
      return style === "Ruffle" ? "ruffle-tissue-box-covers" : "tissue-box-cover";
    case "Kitchen Towel":
      return "kitchen-towels";
    case "Dish Cloth":
      return "dish-cloths-1";
    case "Tote Bag":
      return "tote-bags";
    case "Cosmetic Bag":
      return "cosmetic-bag";
    case "Photo Frame":
      return "photo-frames";
    case "Desk Organizer":
    case "Sticky Note Holder":
      return "stationery-items";
    case "Chair Cushion":
      return "chair-cushions";
    case "Water Bottle Holder":
      return "bottle-covers";
    case "Christmas Stocking":
      return "christmas-hanging-ornaments";
    default:
      return null;
  }
}

const TYPE_HANDLES = new Set(
  RIDHI_MENU.flatMap((section) => section.items.filter((item) => !item.seasonal && item.handle).map((item) => item.handle as string)),
);

export type MenuProduct = { sku: string; kind: string; style: string; listingName: string | null };

/** "more:Bath Towel": the key of a kind's own item in the More section. */
function moreKey(kind: string): string {
  return `more:${kind}`;
}

/**
 * The menu items (keys) one product is offered under: the website collections that list its print, plus a
 * product-type item from its kind when the website lists it under none (only seasonal ones, or not at all),
 * plus Mahjong by name. `collections` maps a website collection to its SKUs (collectionSkus).
 */
export function menuKeysFor(product: MenuProduct, collections: ReadonlyMap<string, WebsiteCollectionSkus>): string[] {
  const keys: string[] = [];
  for (const handle of MENU_HANDLES) if (listedIn(product.sku, collections.get(handle))) keys.push(handle);
  const name = product.listingName ?? "";
  if (product.kind === "Tablecloth" && (product.style === "Mahjong" || /\bmah[\s-]?jongg?\b/i.test(name))) keys.push(MAHJONG_KEY);
  if (!keys.some((key) => TYPE_HANDLES.has(key))) {
    const fallback = fallbackHandle(product.kind, product.style, name);
    if (fallback) keys.push(fallback);
    else if (!keys.includes(MAHJONG_KEY)) keys.push(moreKey(product.kind));
  }
  return keys;
}

export type MenuCategory = { key: string; label: string; group: string };

/**
 * The menu items that have at least one of the offered products, in the website's order, then the More items
 * (A to Z). Items with nothing to offer are left out, so the creator never opens an empty one.
 */
export function menuCategories(usedKeys: ReadonlySet<string>): MenuCategory[] {
  const out: MenuCategory[] = [];
  for (const section of RIDHI_MENU) {
    for (const item of section.items) {
      const key = menuKey(item);
      if (usedKeys.has(key)) out.push({ key, label: item.label, group: section.title });
    }
  }
  const more = [...usedKeys].filter((key) => key.startsWith("more:")).map((key) => key.slice("more:".length));
  for (const kind of more.sort((a, b) => a.localeCompare(b))) {
    out.push({ key: moreKey(kind), label: kind === "Other" || kind === CLASSIC ? "Other Gifts" : pluralKind(kind), group: MORE_SECTION });
  }
  return out;
}
