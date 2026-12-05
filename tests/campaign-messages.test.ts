/**
 * Campaign messages (5 Dec 2026): pasted Amazon links, {campaign_products}, which templates a creator's campaign
 * shows, which one opens first, and the brand's store link. Pure functions only; synthetic names and ASINs.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  campaignProductsText,
  cleanStoreUrl,
  featuredOutcome,
  inSavedOrder,
  isAllowedLinkHost,
  mergeTemplates,
  parseProductLine,
  resolveShortLink,
  type AsinMatch,
} from "@/lib/campaign-messages";
import { pickTemplate } from "@/lib/channels";
import { fillTemplate, remainingPlaceholders } from "@/lib/template";

test("ASINs are read from full links, query parameters and bare ASINs; other text is refused", () => {
  assert.deepEqual(parseProductLine("https://www.amazon.com/Test-Red-Tablecloth/dp/B0TEST0001/ref=sr_1_1?keywords=x"), { kind: "asin", asin: "B0TEST0001" });
  assert.deepEqual(parseProductLine("amazon.com/gp/product/b0test0002"), { kind: "asin", asin: "B0TEST0002" });
  assert.deepEqual(parseProductLine("https://www.amazon.co.uk/s?lp_asin=B0TEST0003"), { kind: "asin", asin: "B0TEST0003" });
  assert.deepEqual(parseProductLine("https://www.amazon.com/something?asin=B0TEST0004&th=1"), { kind: "asin", asin: "B0TEST0004" });
  assert.deepEqual(parseProductLine("  B0TEST0005 "), { kind: "asin", asin: "B0TEST0005" });
  assert.deepEqual(parseProductLine("https://a.co/d/abc123"), { kind: "short", url: "https://a.co/d/abc123" });
  assert.equal(parseProductLine("https://amzn.to/3xyz").kind, "short");
  assert.equal(parseProductLine("tablecloth").kind, "invalid", "a 10-letter word is not an ASIN");
  assert.equal(parseProductLine("https://evil.example/dp/B0TEST0006").kind, "invalid", "only Amazon addresses");
  assert.equal(parseProductLine("https://www.amazon.com/stores/page/abc").kind, "invalid", "an Amazon page without a product");
  assert.equal(parseProductLine("javascript:alert(1)").kind, "invalid");
});

/** A stand-in fetch: answers each address from a table and records every call (with its options). */
function fakeFetch(routes: Record<string, string | null>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const location = routes[url];
    return { status: location ? 301 : 200, headers: new Headers(location ? { location } : {}) };
  };
  return { impl, calls };
}

test("short links are followed by hand, only through Amazon's hosts, and give up after the hop limit", async () => {
  const ok = fakeFetch({ "https://a.co/d/abc123": "https://www.amazon.com/dp/B0TEST0007?ref=x" });
  assert.equal(await resolveShortLink("https://a.co/d/abc123", ok.impl), "B0TEST0007");
  assert.equal(ok.calls.length, 1, "the product address itself is never fetched");
  assert.equal(ok.calls[0].init.redirect, "manual");
  assert.equal(ok.calls[0].init.credentials, "omit", "no cookies");

  // Through amzn.to to a relative Location on amazon.com.
  const chain = fakeFetch({ "https://amzn.to/xyz": "https://www.amazon.com/gp/r/1", "https://www.amazon.com/gp/r/1": "/dp/B0TEST0008" });
  assert.equal(await resolveShortLink("https://amzn.to/xyz", chain.impl), "B0TEST0008");

  // A redirect off Amazon is never followed.
  const evil = fakeFetch({ "https://a.co/d/bad": "https://evil.com/dp/B0TEST0009" });
  assert.equal(await resolveShortLink("https://a.co/d/bad", evil.impl), null);
  assert.equal(evil.calls.length, 1, "evil.com is never called");

  // A loop of redirects stops at the limit.
  const loop = fakeFetch({ "https://a.co/1": "https://a.co/2", "https://a.co/2": "https://a.co/3", "https://a.co/3": "https://a.co/4", "https://a.co/4": "https://a.co/5", "https://a.co/5": "https://www.amazon.com/dp/B0TEST0010" });
  assert.equal(await resolveShortLink("https://a.co/1", loop.impl, { maxHops: 4 }), null);
  assert.equal(loop.calls.length, 4);

  // A dead end, a network error and a slow answer all give null.
  assert.equal(await resolveShortLink("https://a.co/d/none", fakeFetch({}).impl), null);
  assert.equal(await resolveShortLink("https://a.co/d/err", async () => { throw new Error("offline"); }), null);
  const slow = (_url: string, init: RequestInit) =>
    new Promise<never>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  assert.equal(await resolveShortLink("https://a.co/d/slow", slow, { timeoutMs: 20 }), null);

  assert.equal(isAllowedLinkHost("www.amazon.de"), true);
  assert.equal(isAllowedLinkHost("amazon.com.evil.com"), false);
  assert.equal(isAllowedLinkHost("notamazon.com"), false);
});

test("{campaign_products}: live, offered, in-stock products with an ASIN, in the saved order", () => {
  const base = { archived: false, giftable: true, stock: 5 };
  const rows = [
    { id: "p2", asin: "B0TEST0012", color: "Sage", title: "Napkins", ...base },
    { id: "p1", asin: "B0TEST0011", color: "Red", title: "Tablecloth", ...base, stock: null },
    { id: "p3", asin: "B0TEST0013", color: "Gold", title: "Tree Skirt", ...base, stock: 0 },
    { id: "p4", asin: "B0TEST0014", color: "Blue", title: "Runner", ...base, archived: true },
    { id: "p5", asin: null, color: "Green", title: "Stocking", ...base },
    { id: "p6", asin: "B0TEST0016", color: "Pink", title: "Placemat", ...base, giftable: false },
    { id: "p7", asin: "B0TEST0017", color: null, title: "Picture Frame", ...base },
  ];
  const ordered = inSavedOrder(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "gone"], rows);
  assert.equal(
    campaignProductsText(ordered),
    ["• Red Tablecloth – https://www.amazon.com/dp/B0TEST0011", "• Sage Napkins – https://www.amazon.com/dp/B0TEST0012", "• Photo Frame – https://www.amazon.com/dp/B0TEST0017"].join("\n"),
    "out of stock, not live, switched off and no-ASIN products are left out; kinds show by their website names",
  );
  assert.equal(campaignProductsText([]), "");
  // Empty stays visible as a placeholder, so the Message window says what is missing.
  const filled = fillTemplate("Pieces:\n{campaign_products}\nStore: {store_link}", { name: "A", handle: "", platform: "", sender: "", product: "", brand: "", selection_link: "", upload_link: "", amazon_link: "", campaign_products: "", store_link: "" });
  assert.deepEqual(remainingPlaceholders(filled), ["campaign_products", "store_link"]);
});

test("a creator's campaign templates replace the general ones, extras are added, other campaigns and archived ones never show", () => {
  type T = { id: string; name: string; purpose: string; campaignId: string | null; replacesId: string | null; archived: boolean };
  const general: T[] = [
    { id: "g1", name: "First touch", purpose: "first", campaignId: null, replacesId: null, archived: false },
    { id: "g2", name: "Follow-up", purpose: "followup", campaignId: null, replacesId: null, archived: false },
    { id: "g3", name: "Delivery note", purpose: "delivered", campaignId: null, replacesId: null, archived: false },
  ];
  const own: T[] = [
    { id: "x1", name: "First touch", purpose: "first", campaignId: "xmas", replacesId: "g1", archived: false },
    { id: "x2", name: "Email: first message", purpose: "first", campaignId: "xmas", replacesId: null, archived: false },
    { id: "x3", name: "Follow-up", purpose: "followup", campaignId: "xmas", replacesId: "g2", archived: true },
    { id: "m1", name: "First touch", purpose: "first", campaignId: "mahjong", replacesId: "g1", archived: false },
  ];
  assert.deepEqual(mergeTemplates(general, own, "xmas").map((t) => t.id), ["x1", "x2", "g2", "g3"], "an archived version brings the general one back");
  assert.deepEqual(mergeTemplates(general, own, "mahjong").map((t) => t.id), ["m1", "g2", "g3"]);
  assert.deepEqual(mergeTemplates(general, own, null).map((t) => t.id), ["g1", "g2", "g3"]);
  assert.deepEqual(mergeTemplates(general, [], "plain").map((t) => t.id), ["g1", "g2", "g3"], "a campaign without its own messages keeps the general ones");
  // A campaign template passed in the general list by mistake is still not shown.
  assert.deepEqual(mergeTemplates([...general, own[3]], [], "xmas").map((t) => t.id), ["g1", "g2", "g3"]);
});

test("the Message window opens on the campaign's own template for the purpose and channel", () => {
  // The campaign's own come in name order, as the database gives them: "Email: ..." before "First touch".
  const merged = [
    { id: "x2", name: "Email: first message", purpose: "first", campaignId: "xmas" },
    { id: "x1", name: "First touch", purpose: "first", campaignId: "xmas" },
    { id: "g2", name: "Follow-up", purpose: "followup", campaignId: null },
    { id: "g4", name: "Amazon: first message", purpose: "first", campaignId: null },
  ];
  assert.equal(pickTemplate(merged, "first", "dm")?.id, "x1");
  assert.equal(pickTemplate(merged, "first", "email")?.id, "x2", "the email version for email");
  assert.equal(pickTemplate(merged, "first", "amazon")?.id, "g4", "no campaign Amazon message: the general Amazon one, never the long email");
  const withoutAmazon = merged.filter((t) => t.id !== "g4");
  assert.equal(pickTemplate(withoutAmazon, "first", "amazon")?.id, "x1", "no Amazon message at all: the campaign's short text, not the email");
  const ownAmazon = [{ id: "x3", name: "Amazon: first message", purpose: "first", campaignId: "xmas" }, ...merged];
  assert.equal(pickTemplate(ownAmazon, "first", "amazon")?.id, "x3", "the campaign's own Amazon message wins");
  assert.equal(pickTemplate(merged, "followup", "dm")?.id, "g2", "no campaign version: the general one");
  assert.equal(pickTemplate(merged, "welcome_back", "dm")?.id, "x1", "no welcome-back: the campaign's first message");
  // Order in the list does not matter: the campaign's own still wins.
  assert.equal(pickTemplate([merged[3], { id: "g1", name: "First touch", purpose: "first", campaignId: null }, merged[1]], "first", "dm")?.id, "x1");
});

test("adding a pasted ASIN: this brand's live product only; the other brand's is refused without details", () => {
  const live = (over: Partial<AsinMatch> = {}): AsinMatch => ({ id: "r1", brandId: "ridhi", archived: false, giftable: true, stock: 4, ...over });
  assert.deepEqual(featuredOutcome([live()], "ridhi", []), { add: true, id: "r1", note: "added" });
  assert.deepEqual(featuredOutcome([live({ stock: 0 })], "ridhi", []), { add: true, id: "r1", note: "out_of_stock" });
  assert.deepEqual(featuredOutcome([live()], "ridhi", ["r1"]), { add: false, reason: "already" });
  assert.deepEqual(featuredOutcome([], "ridhi", []), { add: false, reason: "not_found" });
  assert.deepEqual(featuredOutcome([live({ id: "c1", brandId: "cotton-print-club" })], "ridhi", []), { add: false, reason: "other_brand" });
  assert.deepEqual(featuredOutcome([live({ archived: true })], "ridhi", []), { add: false, reason: "not_live" });
  assert.deepEqual(featuredOutcome([live({ giftable: false })], "ridhi", []), { add: false, reason: "not_offered" });
  assert.deepEqual(featuredOutcome([live()], "ridhi", ["a", "b"], 2), { add: false, reason: "full" });
  // Two SKUs on one ASIN: the one in stock is chosen.
  assert.deepEqual(featuredOutcome([live({ id: "r0", stock: 0 }), live({ id: "r2", stock: 3 })], "ridhi", []), { add: true, id: "r2", note: "added" });
});

test("the brand's Amazon store link: https Amazon only, tracking parameters removed", () => {
  assert.deepEqual(cleanStoreUrl(""), { ok: true, url: null });
  assert.deepEqual(
    cleanStoreUrl("https://www.amazon.com/stores/TestBrand/page/0000-TEST?ref_=ast_bln&fbclid=abc123&utm_source=ig&lp_context_asin=B0TEST0001"),
    { ok: true, url: "https://www.amazon.com/stores/TestBrand/page/0000-TEST?lp_context_asin=B0TEST0001" },
  );
  assert.deepEqual(cleanStoreUrl("https://www.amazon.com/stores/page/0000-TEST#top"), { ok: true, url: "https://www.amazon.com/stores/page/0000-TEST" });
  assert.equal(cleanStoreUrl("http://www.amazon.com/stores/page/x").ok, false, "https only");
  assert.equal(cleanStoreUrl("https://amazon.com.evil.com/stores").ok, false);
  assert.equal(cleanStoreUrl("not a link").ok, false);
});
