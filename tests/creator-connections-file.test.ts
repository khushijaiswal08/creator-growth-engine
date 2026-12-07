/**
 * Creator Connections file tests: the two Seller Central downloads read as the
 * browser and the server read them (no database). Every name, ASIN and link
 * below is made up.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Papa from "papaparse";
import {
  compactConnectionsGrid,
  connectionsUploadProblem,
  contentLink,
  CONTENT_HEADER,
  detectConnectionsShape,
  MAX_CONNECTIONS_ROWS,
  parseConnectionsCount,
  parseConnectionsDay,
  parseConnectionsMoney,
  PERFORMANCE_HEADER,
  readConnectionsFile,
  sumConnectionsMonths,
  TOO_BIG_TO_SEND,
  TOO_MANY_ROWS,
} from "@/lib/creator-connections-file";

const PERFORMANCE_FIRST_ROW = PERFORMANCE_HEADER.join(",");

/** A CSV as Seller Central writes it: a BOM, then quoted cells; the subtitle runs over several lines. */
function performanceCsv(rows: string[]): string {
  return `﻿${PERFORMANCE_FIRST_ROW}\r\n${rows.join("\r\n")}\r\n`;
}

const SUBTITLE = '"Test subtitle line one,\nline two with ""quotes""\n\nline four"';

function row(date: string, creator: string, asin: string, spend: string, clicks: string, orders: string, sales: string, campaign = "Test Campaign One"): string {
  return [date, "US", "Active", "USD", `"${campaign}"`, SUBTITLE, "01-Nov-2026", "31-Dec-2026", "25.0", "500", `"${creator}"`, asin, spend, clicks, orders, sales].join(",");
}

/** The browser's reading of a CSV: the same call the upload box makes. */
const gridOf = (csv: string) => Papa.parse<string[]>(csv.replace(/^﻿/, ""), { skipEmptyLines: "greedy" }).data;

test("Creator Connections file: the shape is found from the first row, and anything else is refused plainly", () => {
  assert.equal(detectConnectionsShape(gridOf(performanceCsv([row("30-Nov-2026", "Test Creator A", "B000TEST01", "2.50", "4", "1", "10.00")]))), "performance");
  assert.equal(detectConnectionsShape([[...CONTENT_HEADER], ["Test Campaign One", "Test Creator A", "https://www.amazon.com/shop/testcreatora"]]), "content");
  assert.equal(detectConnectionsShape([["﻿Campaign Name", "Creator Name", "Content Link"]]), "content", "a BOM on the first cell is fine");
  assert.equal(detectConnectionsShape([["Date", "Clicks", "Purchases"]]), null);
  const refused = readConnectionsFile([["Campaigns", "Clicks"], ["Test", "3"]]);
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.error : "", /^This is not a Creator Connections download\. Upload the performance report or the content report CSV/, "the action comes first, in plain words");
  assert.match(!refused.ok ? refused.error : "", /unzip it first/);
  assert.match(!refused.ok ? refused.error : "", /"Date, Country, Status\.\.\."/, "only the first columns are named, not the whole header");
  assert.doesNotMatch(!refused.ok ? refused.error : "", /Campaign Subtitle/);
  const empty = readConnectionsFile([[...CONTENT_HEADER]]);
  assert.equal(empty.ok, false, "a header with no rows is refused");
});

test("Creator Connections file: Amazon's day format and ISO both read as plain dates", () => {
  assert.equal(parseConnectionsDay("30-Nov-2026")?.toISOString(), "2026-11-30T00:00:00.000Z");
  assert.equal(parseConnectionsDay("1-Dec-2026")?.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(parseConnectionsDay("2026-11-03")?.toISOString(), "2026-11-03T00:00:00.000Z");
  assert.equal(parseConnectionsDay("31-Nov-2026"), null, "not a real day");
  assert.equal(parseConnectionsDay("30-Foo-2026"), null);
  assert.equal(parseConnectionsDay(""), null);
});

test("Creator Connections file: money and counts are read robustly; text that is not a number is refused", () => {
  assert.equal(parseConnectionsMoney("$1,017.50"), 1017.5);
  assert.equal(parseConnectionsMoney("12.345"), 12.35);
  assert.equal(parseConnectionsMoney(""), 0, "an empty cell is no money, not a bad row");
  assert.equal(parseConnectionsMoney("--"), 0);
  assert.equal(parseConnectionsMoney("-3.20"), -3.2, "a refund");
  assert.equal(parseConnectionsMoney("(3.20)"), -3.2);
  assert.equal(parseConnectionsMoney("$-12.30"), -12.3, "the minus after the dollar sign is a refund too");
  assert.equal(parseConnectionsMoney("USD -5"), -5);
  assert.equal(parseConnectionsMoney("-$5"), -5);
  assert.equal(parseConnectionsMoney("abc"), null);
  assert.equal(parseConnectionsCount("1,204"), 1204);
  assert.equal(parseConnectionsCount(""), 0);
  assert.equal(parseConnectionsCount("2.5"), null);
  assert.equal(parseConnectionsCount("x"), null);
});

test("Creator Connections file: the multi-line subtitle stays one cell, duplicates merge, bad rows are counted", () => {
  const csv = performanceCsv([
    row("30-Nov-2026", "Test Creator A", "B000TEST01", "2.50", "4", "1", "10.00"),
    row("30-Nov-2026", "Test Creator A", "b000test01", "$1.25", "2", "1", "$5.00"),
    row("29-Nov-2026", "Test Creator B", "B000TEST02", "0", "7", "0", "0"),
    row("not a day", "Test Creator B", "B000TEST02", "0", "1", "0", "0"),
    row("28-Nov-2026", "Test Creator B", "B000TEST02", "0", "lots", "0", "0"),
    "",
  ]);
  const grid = gridOf(csv);
  assert.ok(grid.slice(1).every((cells) => cells.length === PERFORMANCE_HEADER.length), "every row has the 16 columns despite line breaks in the subtitle");
  const read = readConnectionsFile(grid);
  assert.ok(read.ok && read.shape === "performance");
  if (!read.ok || read.shape !== "performance") return;
  assert.equal(read.rows.length, 2);
  assert.equal(read.merged, 1, "the same day, campaign, creator and ASIN twice is added together");
  assert.equal(read.skipped, 2);
  const a = read.rows.find((entry) => entry.creatorKey === "testcreatora")!;
  assert.deepEqual([a.clicks, a.orders, a.salesUsd, a.commissionUsd, a.commissionRate, a.asin], [6, 2, 15, 3.75, 25, "B000TEST01"]);
  assert.equal(a.day.toISOString(), "2026-11-30T00:00:00.000Z");
  assert.ok(!Object.values(a).some((value) => typeof value === "string" && value.includes("subtitle")), "the subtitle is never kept");
  // The browser sends only the columns that are read: the subtitle stays behind, and the server reads the same rows.
  const compact = compactConnectionsGrid(grid);
  assert.ok(!compact.flat().some((cell) => cell.includes("subtitle")));
  const again = readConnectionsFile(compact);
  assert.ok(again.ok && again.shape === "performance" && again.rows.length === 2 && again.merged === 1);
});

test("Creator Connections file: amounts in another currency are refused", () => {
  const csv = performanceCsv([row("30-Nov-2026", "Test Creator A", "B000TEST01", "2.50", "4", "1", "10.00").replace(",USD,", ",EUR,")]);
  const read = readConnectionsFile(gridOf(csv));
  assert.equal(read.ok, false);
  assert.match(!read.ok ? read.error : "", /US dollars/);
});

test("Creator Connections file: content links are classified by site; only http and https are kept", () => {
  assert.equal(contentLink("https://www.amazon.com/shop/testcreatora")?.kind, "amazon_shop");
  assert.equal(contentLink("https://www.amazon.com/live/video/0123testvideo")?.kind, "amazon_video");
  assert.equal(contentLink("https://www.amazon.com/vdp/0123testvideo")?.kind, "amazon_video");
  assert.equal(contentLink("https://pin.it/TestPin01")?.kind, "pinterest");
  assert.equal(contentLink("https://www.instagram.com/stories/testcreatora/123")?.kind, "instagram");
  assert.equal(contentLink("https://example-test-shop.net/deal")?.kind, "other");
  assert.equal(contentLink("https://amazon.com.example-test.net/shop/x")?.kind, "other", "a look-alike host is not Amazon");
  assert.equal(contentLink(" https://pin.it/ Test ")?.url, "https://pin.it/Test", "whitespace is taken out");
  assert.equal(contentLink("pin.it/TestPin02")?.url, "https://pin.it/TestPin02");
  assert.equal(contentLink("https://www.amazon.com/shop/testcreatora")?.host, "amazon.com");
  assert.equal(contentLink("javascript:alert(1)"), null);
  assert.equal(contentLink("JavaScript:alert(1)"), null);
  assert.equal(contentLink("data:text/html,hello"), null);
  assert.equal(contentLink("ftp://test.example/file"), null);
  assert.equal(contentLink(""), null);
  const read = readConnectionsFile([
    [...CONTENT_HEADER],
    ["Test Campaign One", "Test Creator A", "https://www.amazon.com/shop/testcreatora"],
    ["Test Campaign One", "Test Creator A", "https://www.amazon.com/shop/testcreatora"],
    ["Test Campaign One", "Test Creator B", "javascript:alert(1)"],
    ["Test Campaign One", "", "https://pin.it/TestPin01"],
  ]);
  assert.ok(read.ok && read.shape === "content");
  if (!read.ok || read.shape !== "content") return;
  assert.deepEqual([read.rows.length, read.merged, read.skipped], [1, 1, 2]);
});

test("Creator Connections file: months add up the day rows per creator, and the latest spelling is kept", () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const sums = sumConnectionsMonths([
    { day: day("2026-11-02"), creatorKey: "testcreatora", amazonCreatorName: "test creator a", clicks: 3, orders: 1, salesUsd: 10.1, commissionUsd: 2.53 },
    { day: day("2026-11-30"), creatorKey: "testcreatora", amazonCreatorName: "Test Creator A", clicks: 2, orders: 1, salesUsd: 20.2, commissionUsd: 5.05 },
    { day: day("2026-12-01"), creatorKey: "testcreatora", amazonCreatorName: "Test Creator A", clicks: 1, orders: 0, salesUsd: 0, commissionUsd: 0 },
    { day: day("2026-11-15"), creatorKey: "testcreatorb", amazonCreatorName: "Test Creator B", clicks: 9, orders: 2, salesUsd: 0.1, commissionUsd: 0.2 },
    { day: day("2026-11-16"), creatorKey: "testcreatorb", amazonCreatorName: "Test Creator B", clicks: 0, orders: 0, salesUsd: 0.2, commissionUsd: 0.1 },
  ]);
  const find = (key: string, month: string) => sums.find((sum) => sum.creatorKey === key && sum.month.toISOString().startsWith(month));
  const nov = find("testcreatora", "2026-11")!;
  assert.deepEqual([nov.clicks, nov.orders, nov.salesUsd, nov.commissionUsd, nov.amazonCreatorName], [5, 2, 30.3, 7.58, "Test Creator A"]);
  assert.equal(nov.month.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(find("testcreatora", "2026-12")!.clicks, 1, "December is its own month");
  const b = find("testcreatorb", "2026-11")!;
  assert.deepEqual([b.salesUsd, b.commissionUsd], [0.3, 0.3], "money is kept to the cent with no float drift");
  assert.equal(sums.length, 3);
});

test("Creator Connections: the labels say uploaded or typed, and stay apart from link sales", async () => {
  const { CONNECTIONS_EXPLAINED, CONNECTIONS_LABEL } = await import("@/lib/creator-connections");
  assert.match(CONNECTIONS_LABEL, /uploaded or typed/);
  assert.match(CONNECTIONS_LABEL, /kept apart from link sales/);
  assert.match(CONNECTIONS_EXPLAINED, /never added/);
});

test("Creator Connections file: a file over the row limit is refused whole, never saved in part", () => {
  const body = Array.from({ length: MAX_CONNECTIONS_ROWS + 5 }, (_, index) => ["Test Campaign One", "Test Creator A", `https://www.amazon.com/shop/testcreatora?n=${index}`]);
  const compacted = compactConnectionsGrid([[...CONTENT_HEADER], ...body]);
  assert.equal(compacted.length, MAX_CONNECTIONS_ROWS + 2, "the header, the limit and one row more are sent");
  assert.equal(connectionsUploadProblem(compacted), TOO_MANY_ROWS, "the browser says so before sending");
  const read = readConnectionsFile(compacted);
  assert.equal(read.ok, false, "the server refuses it too");
  assert.equal(!read.ok ? read.error : "", TOO_MANY_ROWS);
  const atLimit = compactConnectionsGrid([[...CONTENT_HEADER], ...body.slice(0, MAX_CONNECTIONS_ROWS)]);
  assert.equal(connectionsUploadProblem(atLimit), null, "exactly the limit is fine");
  assert.equal(readConnectionsFile(atLimit).ok, true);
  assert.equal(connectionsUploadProblem([[...CONTENT_HEADER], ["x".repeat(3_600_000), "Test Creator A", "https://pin.it/test"]]), TOO_BIG_TO_SEND, "too large for one upload is said before sending");
});

test("My Whimsical Corner is its own brand: a listing on CPC's account that says Whimsical Corner is MWC's, nothing else moves", async () => {
  const { BRANDS, brandForListing, brandShortName, guestBrandOf, sellerAccountOf } = await import("../src/lib/brands");
  assert.deepEqual(BRANDS.map((brand) => brand.short), ["Ridhi", "CPC", "MWC"], "three brands, in this order");
  assert.equal(brandShortName("my-whimsical-corner"), "MWC");
  assert.equal(sellerAccountOf("my-whimsical-corner"), "cotton-print-club", "MWC's listings sit on CPC's seller account");
  assert.equal(sellerAccountOf("ridhi"), "ridhi");
  const named = (name: string, brandName = "") => ({ brandName, name });
  // A CPC report row or an ERP row filed under CPC.
  assert.equal(brandForListing("cotton-print-club", named("The Whimsical Corner Pillow Insert 18x18, Set of 2")), "my-whimsical-corner");
  assert.equal(brandForListing("cotton-print-club", named("MY WHIMSICAL CORNER Test Insert")), "my-whimsical-corner", "any capitalisation");
  assert.equal(brandForListing("cotton-print-club", named("Test Insert", "The Whimsical Corner")), "my-whimsical-corner", "Amazon's brand field counts too");
  assert.equal(brandForListing("cotton-print-club", named("CPC Sage Green Test Tablecloth")), "cotton-print-club", "a CPC listing without the words stays CPC");
  assert.equal(brandForListing("cotton-print-club", named("CPC Whimsical Test Napkins")), "cotton-print-club", "one of the words alone is not enough");
  assert.equal(brandForListing("cotton-print-club", named("CPC Whimsicalcorner Test")), "cotton-print-club", "the words must stand as words");
  assert.equal(brandForListing("ridhi", named("Ridhi The Whimsical Corner Test Runner")), "ridhi", "Ridhi's listings never move: no brand shares its account");
  assert.equal(brandForListing("my-whimsical-corner", named("Test Insert")), "my-whimsical-corner", "a row already filed under MWC stays MWC");
  assert.equal(guestBrandOf("cotton-print-club", named("My Whimsical Corner Block Print- 25% commission - Test product")), "my-whimsical-corner", "the Creator Connections campaign name is MWC's");
  assert.equal(guestBrandOf("cotton-print-club", named("CPC Block Print- Test product")), null);
  assert.equal(guestBrandOf("ridhi", named("My Whimsical Corner Test")), null);
});

test("the MWC name is taken off the front of a product label, like the other brands' names", async () => {
  const { productLabel } = await import("../src/lib/template");
  assert.equal(productLabel({ title: "Pillow Insert", color: null, size: "18x18", listingName: "The Whimsical Corner Test Pillow Insert, Set of 2" }), "Test Pillow Insert · 18x18");
});

test("no brand count is assumed in the portal's wording: 'both brands' and 'the other brand' are gone", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const path = await import("node:path");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts)$/.test(name)) files.push(full);
    }
  };
  walk(path.join(process.cwd(), "src"));
  const found = files.flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .map((line, index) => ({ file, line: index + 1, text: line }))
      .filter((entry) => /\b(both|two) brands\b|\bthe other brand\b|Ridhi Block Print or Cotton Print Club/i.test(entry.text)),
  );
  assert.deepEqual(found.map((entry) => `${path.relative(process.cwd(), entry.file)}:${entry.line}`), []);
});

test("the Admin advice follows what went wrong: Meta's permission refusal and a slow ERP are not told to replace their key", async () => {
  const { fixFor, HEALTH_SERVICES } = await import("../src/lib/connection-health");
  assert.match(fixFor("post_finder", "Meta could not be used: (#10) Application does not have permission for this action"), /permission.*key is fine/s);
  assert.equal(fixFor("post_finder", "Meta refused the key (META_ACCESS_TOKEN expired or invalid)."), HEALTH_SERVICES.post_finder.fix);
  assert.match(fixFor("erp_products", "The ERP did not answer in time (TimeoutError). It is tried again next hour."), /Umesh.*faster/s);
  assert.equal(fixFor("erp_products", "The ERP refused Creator Setu's key."), HEALTH_SERVICES.erp_products.fix);
});
