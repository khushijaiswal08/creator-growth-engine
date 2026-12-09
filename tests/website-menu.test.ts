/**
 * Ridhi website menu on the selection link (8 Dec 2026): which menu items a product is offered under, and the
 * list the creator sees. Pure functions only; synthetic SKUs.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readWebsiteCollection } from "../src/lib/website-collections";
import { collectionSkus, fallbackHandle, listedIn, MENU_HANDLES, menuCategories, menuKeysFor, printOfSku, RIDHI_MENU } from "../src/lib/website-menu";

const site = (entries: Record<string, string[]>) => new Map(Object.entries(entries).map(([handle, skus]) => [handle, collectionSkus(skus)]));

test("the print of a SKU is kept only when the last part is a size", () => {
  assert.equal(printOfSku("rtcru165-6090"), "RTCRU165");
  assert.equal(printOfSku("RTCRU165-70108"), "RTCRU165");
  assert.equal(printOfSku("RWBT353"), null);
  assert.equal(printOfSku("R-BB-129"), null);
  assert.equal(printOfSku("RKT-72"), null);
  assert.equal(printOfSku("R-PF-4X6-72"), null);
});

test("another size of a listed print matches; another print of a listed family does not", () => {
  const listed = collectionSkus(["RKT-72", "RTCRU165-5454"]);
  assert.ok(listedIn("rkt-72", listed));
  assert.ok(!listedIn("RKT-516", listed));
  assert.ok(listedIn("RTCRU165-6090", listed));
  assert.ok(!listedIn("RTCRU166-6090", listed));
});

test("a product the website lists is offered under those collections only", () => {
  const keys = menuKeysFor(
    { sku: "RTC165-6090", kind: "Tablecloth", style: "Rectangle & Square", listingName: "Ridhi Oak Brown Rectangle Tablecloth" },
    site({ "rectangle-tablecloths": ["RTC165-6060"], "the-fall-collection": ["RTC165-6090"], "round-tablecloths": ["RTC999-70"] }),
  );
  assert.deepEqual(keys, ["rectangle-tablecloths", "the-fall-collection"]);
});

test("a product only in a seasonal collection also gets its product-type item", () => {
  const keys = menuKeysFor(
    { sku: "RRTC7-70", kind: "Tablecloth", style: "Round", listingName: "Ridhi Round Tablecloth 70 Inch" },
    site({ "the-winter-collection": ["RRTC7-90"] }),
  );
  assert.deepEqual(keys, ["the-winter-collection", "round-tablecloths"]);
});

test("before the website is read, every product still has an item from its kind", () => {
  const none = site({});
  assert.deepEqual(menuKeysFor({ sku: "X1", kind: "Pillow Cover", style: "Ruffle Sham", listingName: "" }, none), ["sham-covers"]);
  assert.deepEqual(menuKeysFor({ sku: "X2", kind: "Bath Towel", style: "Classic", listingName: "" }, none), ["more:Bath Towel"]);
  assert.deepEqual(menuKeysFor({ sku: "X3", kind: "Tablecloth", style: "Mahjong", listingName: "Mahjong Tablecloth" }, none), ["rule:mahjong"]);
  assert.deepEqual(menuKeysFor({ sku: "X4", kind: "Tablecloth", style: "Rectangle & Square", listingName: "Scallop Rectangle Tablecloth" }, none), [
    "piping-scallop-stripe-tablecloth",
  ]);
});

test("fallbacks only point at items the menu has", () => {
  const handles = new Set(MENU_HANDLES);
  for (const [kind, style] of [
    ["Tablecloth", "Ruffle"], ["Placemats", "Round"], ["Napkins", "Embroidered"], ["Tissue Box Cover", "Ruffle"], ["Pillow Cover", "Boho"],
    ["Water Bottle Holder", "Quilted"], ["Sticky Note Holder", "Classic"], ["Christmas Stocking", "Classic"],
  ]) {
    const handle = fallbackHandle(kind, style, "");
    assert.ok(handle && handles.has(handle), `${kind} ${style} -> ${handle}`);
  }
  assert.equal(fallbackHandle("Placemats", "Rectangle", ""), null);
});

test("the list keeps the website's order, skips empty items and puts More last", () => {
  const list = menuCategories(new Set(["more:Lampshade", "the-fall-collection", "round-tablecloths", "rectangle-tablecloths", "quilts", "more:Other"]));
  assert.deepEqual(
    list.map((item) => `${item.group}: ${item.label}`),
    ["Dining Room: Rectangle Tablecloths", "Dining Room: Round Tablecloths", "Bedroom: Quilts", "Seasonal: The Fall Collection", "More: Lampshades", "More: Other Gifts"],
  );
});

test("no menu item appears twice", () => {
  const handles = RIDHI_MENU.flatMap((section) => section.items.map((item) => item.handle ?? "rule"));
  assert.equal(new Set(handles).size, handles.length);
});

test("reading a collection keeps only SKU prints and follows the pages", async () => {
  const pages = [
    { products: Array.from({ length: 250 }, (_, i) => ({ title: "x", variants: [{ sku: `RTC${i}-6090` }, { sku: `RTC${i}-70108` }] })) },
    { products: [{ variants: [{ sku: "RNP5" }, { sku: null }] }] },
  ];
  const seen: string[] = [];
  const fake = (async (url: string) => {
    seen.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return new Response(JSON.stringify(pages[page - 1] ?? { products: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await readWebsiteCollection("round-tablecloths", { fetchImpl: fake });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.products, 251);
    assert.equal(result.skus.length, 501);
    assert.ok(result.skus.includes("RNP5"));
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.every((url) => url.startsWith("https://ridhiblockprint.com/collections/round-tablecloths/products.json")));
});

test("a busy store's web page or a bad name is an error, not an empty list", async () => {
  const html = (async () => new Response("<!DOCTYPE html><p>Too many requests</p>", { status: 200 })) as unknown as typeof fetch;
  assert.deepEqual(await readWebsiteCollection("quilts", { fetchImpl: html }), { ok: false, error: "The website's answer was not a product list." });
  assert.equal((await readWebsiteCollection("../admin", { fetchImpl: html })).ok, false);
});
