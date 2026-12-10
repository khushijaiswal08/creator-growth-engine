/**
 * Brand isolation, proved against the real built app:
 *
 *   pnpm build
 *   pnpm test:isolation
 *
 * Starts the production server on a throwaway in-memory Postgres with one
 * creator, campaign, product and gift order per brand, signs in as the
 * Cotton Print Club user and as the Ridhi user, and tries to reach the other
 * brand's records by direct address and by forged Server Action calls. Every
 * attempt must come back 404 or 403 (401 for the scheduler) and leave the
 * database untouched. Admin pages must be 404 for both marketers.
 */
import assert from "node:assert/strict";
import { exec, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const DB_PORT = 54332;
const APP_PORT = 3999;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const DB_URL = `postgresql://postgres:postgres@127.0.0.1:${DB_PORT}/postgres?sslmode=disable&connection_limit=1&pgbouncer=true`;
const PASSWORD = "Test-password-1";

let pglite: PGlite;
let socket: PGLiteSocketServer;
let server: ChildProcess;
let db: PrismaClient;

type BrandFixture = {
  user: { email: string };
  campaignId: string;
  influencerId: string;
  profileId: string;
  creatorId: string;
  giftId: string;
  assetId: string;
  uploadToken: string;
  linkId: string;
  ccImportId: string;
  ccContentImportId: string;
};

/** The name key the Creator Connections uploads use: no case, spaces or punctuation. */
const ccKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const fixtures: Record<string, BrandFixture> = {};

/** Server Action ids by exported name, from the manifest the build writes. */
function actionIds(): Map<string, string> {
  const manifest = JSON.parse(readFileSync(path.resolve(".next/server/server-reference-manifest.json"), "utf8")) as {
    node: Record<string, { exportedName?: string }>;
  };
  const ids = new Map<string, string>();
  for (const [id, entry] of Object.entries(manifest.node)) {
    if (entry.exportedName) ids.set(entry.exportedName, id);
  }
  return ids;
}

async function waitForServer(): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("The production server did not start. Run `pnpm build` first.");
}

/** Signs in through Auth.js the way the browser does, and returns the session cookie. */
async function signIn(email: string): Promise<string> {
  const csrf = await fetch(`${BASE}/api/auth/csrf`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const jar = csrf.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const response = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar },
    body: new URLSearchParams({ email, password: PASSWORD, csrfToken, callbackUrl: `${BASE}/today` }),
  });
  const session = response.headers.getSetCookie().find((c) => c.includes("session-token="));
  assert.ok(session && !session.includes("session-token=;"), `sign-in as ${email} should set a session cookie (status ${response.status})`);
  return session.split(";")[0];
}

async function get(cookie: string, pathname: string): Promise<Response> {
  return fetch(`${BASE}${pathname}`, { headers: { cookie }, redirect: "manual" });
}

/** Calls a Server Action directly, as a tampered browser would. */
async function callAction(cookie: string, id: string, args: unknown[]): Promise<Response> {
  return fetch(`${BASE}/today`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "next-action": id, "content-type": "text/plain;charset=UTF-8", accept: "text/x-component" },
    body: JSON.stringify(args),
  });
}

before(async () => {
  assert.ok(existsSync(path.resolve(".next/BUILD_ID")), "No production build found: run `pnpm build` first.");

  pglite = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1", maxConnections: 10 });
  await socket.start();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL: DB_URL,
    DIRECT_URL: DB_URL,
    AUTH_SECRET: randomBytes(33).toString("base64"),
    AUTH_TRUST_HOST: "true",
    APP_URL: BASE,
    ADDRESS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    CRON_SECRET: "test-cron-secret",
    PORT: String(APP_PORT),
  };
  await promisify(exec)("pnpm exec prisma migrate deploy", { env });

  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: DB_URL } } });

  const hash = await bcrypt.hash(PASSWORD, 4);
  for (const brand of ["ridhi", "cotton-print-club"] as const) {
    const user = await db.user.create({
      data: { name: `${brand} marketer`, email: `${brand}@example.com`, passwordHash: hash, role: "marketer", brandId: brand },
    });
    const campaign = await db.campaign.create({
      data: { name: `${brand} campaign`, brandId: brand, brief: "Gifting.", nicheKeywords: ["home"], negativeKeywords: [], status: "active" },
    });
    const influencer = await db.influencer.create({
      data: { name: `${brand} creator`, profiles: { create: { platform: "instagram", handle: `${brand}_creator` } } },
    });
    const profile = await db.socialProfile.findFirstOrThrow({ where: { influencerId: influencer.id } });
    const creator = await db.campaignCreator.create({
      data: { campaignId: campaign.id, influencerId: influencer.id, status: "address_collected", ownerId: user.id },
    });
    const product = await db.product.create({
      data: { brandId: brand, sku: `${brand}-SKU`, title: "Tablecloth", stock: 5, amazonUrl: "https://www.amazon.com/dp/B0ISOLATION" },
    });
    const gift = await db.giftOrder.create({
      data: {
        campaignCreatorId: creator.id,
        productId: product.id,
        status: "approved",
        shipName: "Someone",
        address1: "1 Street",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "United States",
      },
    });
    // A file the creator sent through their upload link, and the link itself.
    const uploadToken = `${brand.replace(/-/g, "")}uploadtoken0123456789abcdef`;
    await db.campaignCreator.update({ where: { id: creator.id }, data: { uploadToken, uploadExpiresAt: new Date(Date.now() + 86_400_000) } });
    const asset = await db.contentAsset.create({
      data: {
        campaignCreatorId: creator.id,
        kind: "video",
        fileName: `${brand}-reel.mp4`,
        contentType: "video/mp4",
        sizeBytes: 1000,
        storageKey: `content/${brand}/${creator.id}/asset/${brand}-reel.mp4`,
        status: "received",
        usageRights: "paid",
        receivedAt: new Date(),
      },
    });
    // An Amazon tracking link with a day of numbers, so the Amazon report has something to show or hide.
    const link = await db.attributionLink.create({ data: { campaignCreatorId: creator.id, url: `https://www.amazon.com/dp/B0ISOLATION?maas=m_${brand}&ref_=aa_maas`, maas: `m_${brand}`, asin: "B0ISOLATION", adGroupName: `${brand}-adgroup`, addedById: user.id } });
    const reportImport = await db.reportImport.create({ data: { brandId: brand, kind: "attribution", fileName: `${brand}.csv`, periodStart: new Date(), periodEnd: new Date(), rows: 1, matched: 1, importedById: user.id } });
    await db.attributionStat.create({ data: { linkId: link.id, periodStart: new Date(Date.now() - 3 * 86_400_000), periodEnd: new Date(Date.now() - 3 * 86_400_000), clicks: brand === "ridhi" ? 111 : 222, purchases: 3, productSales: 99, importId: reportImport.id } });
    // A name from the brand's Attribution upload that matched no creator link (for "Link to a creator" and "Not a creator").
    await db.attributionNameStat.create({ data: { brandId: brand, name: `${brand} campaign name`, nameKey: `${brand} campaign name`.replace(/[^a-z0-9]+/g, " ").trim(), level: "campaign", periodStart: new Date(Date.now() - 3 * 86_400_000), periodEnd: new Date(Date.now() - 3 * 86_400_000), purchases: 2, productSales: 55, importId: reportImport.id } });
    // A Creator Connections month typed in for the brand's creator, with sales only this brand has.
    const thisMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    await db.creatorConnectionsMonth.create({ data: { brandId: brand, campaignCreatorId: creator.id, influencerId: influencer.id, amazonCreatorName: `${brand} amazon storefront`, month: thisMonth, clicks: 50, orders: 4, salesUsd: brand === "ridhi" ? 7771 : 8882, commissionUsd: 77, enteredById: user.id } });
    // Creator Connections uploads (made-up rows): a performance and a content upload, one Amazon name linked to the
    // brand's creator and one not linked yet, each with a content link only this brand has.
    const ccImport = await db.reportImport.create({ data: { brandId: brand, kind: "connections", fileName: `${brand}-cc.csv`, periodStart: thisMonth, periodEnd: thisMonth, rows: 1, matched: 1, importedById: user.id } });
    await db.creatorConnectionsDay.create({ data: { brandId: brand, day: thisMonth, campaignName: `${brand} cc campaign`, amazonCreatorName: `${brand} cc name`, creatorKey: ccKey(`${brand} cc name`), asin: "B000TEST01", clicks: 3, orders: 1, salesUsd: 12, commissionUsd: 3, importId: ccImport.id } });
    const ccContentImport = await db.reportImport.create({ data: { brandId: brand, kind: "connections_content", fileName: `${brand}-cc-content.csv`, periodStart: thisMonth, periodEnd: thisMonth, rows: 2, matched: 1, importedById: user.id } });
    for (const [name, post] of [[`${brand} cc name`, `${brand}ccpost`], [`${brand} unlinked cc`, `${brand}unlinkedpost`]]) {
      const content = await db.creatorConnectionsContent.create({ data: { brandId: brand, campaignName: `${brand} cc campaign`, amazonCreatorName: name, creatorKey: ccKey(name), url: `https://www.instagram.com/p/${post}/`, kind: "instagram", importId: ccContentImport.id } });
      await db.creatorConnectionsContentImport.create({ data: { contentId: content.id, importId: ccContentImport.id } });
    }
    await db.creatorConnectionsName.create({ data: { brandId: brand, creatorKey: ccKey(`${brand} cc name`), amazonCreatorName: `${brand} cc name`, influencerId: influencer.id, decidedById: user.id } });
    fixtures[brand] = { user, campaignId: campaign.id, influencerId: influencer.id, profileId: profile.id, creatorId: creator.id, giftId: gift.id, assetId: asset.id, uploadToken, linkId: link.id, ccImportId: ccImport.id, ccContentImportId: ccContentImport.id };
  }

  server = spawn("pnpm", ["exec", "next", "start", "-p", String(APP_PORT), "-H", "127.0.0.1"], { env, shell: true, stdio: "ignore" });
  await waitForServer();
});

after(async () => {
  if (server?.pid) await promisify(exec)(`taskkill /PID ${server.pid} /T /F`).catch(() => undefined);
  await db?.$disconnect();
  await socket?.stop();
  await pglite?.close();
});

for (const [mine, theirs] of [
  ["cotton-print-club", "ridhi"],
  ["ridhi", "cotton-print-club"],
] as const) {
  test(`the ${mine} user cannot reach ${theirs} records by address, file, admin page or forged action`, async () => {
    const me = fixtures[mine];
    const other = fixtures[theirs];
    const cookie = await signIn(me.user.email);

    // Own records open; the other brand's do not exist for this person.
    const own = await get(cookie, `/influencers/${me.influencerId}`);
    assert.equal(own.status, 200, `own creator page should open (redirected to ${own.headers.get("location")})`);
    assert.equal((await get(cookie, `/campaigns/${me.campaignId}`)).status, 200);
    assert.equal((await get(cookie, "/reports/outreach")).status, 200);
    assert.equal((await get(cookie, "/settings")).status, 200);
    assert.equal((await get(cookie, "/reports/performance")).status, 200);
    assert.equal((await get(cookie, "/influencers/ranking")).status, 200);
    assert.equal((await get(cookie, `/reports/outreach/export?campaign=${me.campaignId}`)).status, 200);
    assert.equal((await get(cookie, `/campaigns/${me.campaignId}?view=list`)).status, 200);
    assert.equal((await get(cookie, "/content")).status, 200);
    // The search box finds the own brand's creator and never the other brand's, though both are called "creator".
    const found = await (await get(cookie, "/search?q=creator")).text();
    assert.match(found, new RegExp(`${mine} creator`), "search lists the own brand's creator");
    assert.doesNotMatch(found, new RegExp(`${theirs} creator`), "search never lists the other brand's creator");
    const results: Record<string, number> = {};
    const refused = [
      `/influencers/${other.influencerId}`,
      `/campaigns/${other.campaignId}`,
      `/campaigns/${other.campaignId}/review`,
      `/campaigns/${other.campaignId}/export`,
      `/campaigns/${other.campaignId}/review/export`,
      `/orders/export?brand=${theirs}`,
      "/admin",
      "/admin/products",
      "/admin/users",
      "/admin/templates",
      "/admin/suppression",
      "/admin/calibration",
      "/admin/tidy-up",
      `/reports/outreach/export?campaign=${other.campaignId}`,
      `/reports/performance/export?campaign=${other.campaignId}`,
      `/reports/amazon/export?brand=${theirs}`,
      `/reports/amazon/export?brand=${theirs}&period=last-quarter`,
    ];
    for (const pathname of refused) {
      const status = (await get(cookie, pathname)).status;
      results[pathname] = status;
      assert.ok(status === 404 || status === 403, `${pathname} answered ${status} for the ${mine} user`);
    }
    // The orders file for the own brand works, and never carries the other brand's order.
    const file = await (await get(cookie, `/orders/export?brand=${mine}`)).text();
    assert.match(file, new RegExp(`${mine}-SKU`));
    assert.doesNotMatch(file, new RegExp(`${theirs}-SKU`));
    // The Amazon sales file is one brand per file: the own brand's works, never carrying the other brand's creator or clicks.
    const amazonFile = await get(cookie, `/reports/amazon/export?brand=${mine}&period=this-quarter`);
    // Ridhi has no Amazon tools (10 Dec 2026): its Amazon sales file does not exist.
    if (mine === "ridhi") assert.equal(amazonFile.status, 404, "Ridhi has no Amazon sales file");
    else {
    assert.equal(amazonFile.status, 200);
    const amazonText = await amazonFile.text();
    assert.match(amazonText, new RegExp(`${mine} creator`), "the Amazon file lists the own brand's creator");
    assert.doesNotMatch(amazonText, new RegExp(`${theirs} creator`), "the Amazon file never lists the other brand's creator");
    assert.doesNotMatch(amazonText, new RegExp(theirs === "ridhi" ? ",111," : ",222,"), "nor the other brand's clicks");
    }
    // With no brand named, a one-brand user gets their own brand's file.
    // Ridhi has no Amazon tools (10 Dec 2026): its own Amazon figures are not shown anywhere, so only CPC's are looked for.
    const amazonTools = mine !== "ridhi";
    if (amazonTools) assert.match(await (await get(cookie, "/reports/amazon/export")).text(), new RegExp(`${mine} creator`));
    // The ranking file follows what the person sees: the own brand's creator, never the other brand's,
    // whatever brand or period is put in the address.
    for (const pathname of ["/influencers/ranking/export", `/influencers/ranking/export?brand=${theirs}&period=90-days&sort=links`]) {
      const ranking = await get(cookie, pathname);
      assert.equal(ranking.status, 200, `${pathname} should answer 200`);
      const rankingText = await ranking.text();
      assert.match(rankingText, new RegExp(`${mine} creator`), "the ranking file lists the own brand's creator");
      assert.doesNotMatch(rankingText, new RegExp(`${theirs} creator`), "the ranking file never lists the other brand's creator");
      assert.doesNotMatch(rankingText, /1 Street/, "the ranking file never carries a street address");
    }
    // Creator Connections uploads: the own brand's content links and names to link show on Amazon sales, the other brand's never do.
    const amazonConnections = await (await get(cookie, "/reports/amazon")).text();
    if (amazonTools) assert.match(amazonConnections, new RegExp(`${mine}ccpost`), "the Amazon page lists the own brand's content link");
    if (amazonTools) assert.match(amazonConnections, new RegExp(`${mine} unlinked cc`), "and the own brand's name to link");
    assert.doesNotMatch(amazonConnections, new RegExp(`${theirs}ccpost|${theirs}unlinkedpost`), "never the other brand's content links");
    assert.doesNotMatch(amazonConnections, new RegExp(`${theirs} (unlinked cc|cc name|cc campaign)`), "nor the other brand's Amazon names or campaigns");
    // Creator Connections months: the own brand's show on Amazon sales and Performance, the other brand's never do.
    if (amazonTools) assert.match(await (await get(cookie, "/reports/amazon")).text(), new RegExp(`${mine} amazon storefront`), "the Amazon page lists the own brand's Creator Connections month");
    assert.doesNotMatch(await (await get(cookie, "/reports/amazon")).text(), new RegExp(`${theirs} amazon storefront`), "never the other brand's");
    const performancePage = await (await get(cookie, "/reports/performance?period=this-month")).text();
    if (amazonTools) assert.match(performancePage, /\$8,882/, "Performance shows the own brand's Creator Connections sales");
    assert.doesNotMatch(performancePage, new RegExp(theirs === "ridhi" ? "\\$7,771" : "\\$8,882"), "never the other brand's");
    // A brand in the Performance link (the weekly email's report link) narrows the report; naming the other brand never widens it.
    const askedOther = await (await get(cookie, `/reports/performance?period=this-month&brand=${theirs}`)).text();
    if (amazonTools) assert.match(askedOther, /\$8,882/, "a link naming the other brand still shows only the own brand");
    assert.doesNotMatch(askedOther, new RegExp(theirs === "ridhi" ? "\\$7,771" : "\\$8,882"), "and never the other brand's figures");
    const performanceCsv = await get(cookie, `/reports/performance/export?period=this-month&brand=${theirs}`);
    assert.equal(performanceCsv.status, 200);
    // The Amazon columns are per brand: a one-brand person gets only their own brand's set, never the other brand's.
    const performanceCsvText = await performanceCsv.text();
    if (amazonTools) assert.match(performanceCsvText, /Sales from creator links \(\$\)/, "the CSV has the creator link sales columns");
    assert.doesNotMatch(performanceCsvText, theirs === "ridhi" ? /Ridhi Block Print/ : /Cotton Print Club/, "never a column or row of the other brand");
    // Waiting for content: with both brands' gifts shipped, the own creator is listed and the other brand's never is.
    await db.giftOrder.updateMany({ where: { id: { in: [me.giftId, other.giftId] } }, data: { shippedAt: new Date(Date.now() - 2 * 86_400_000) } });
    try {
      const outreachPage = await (await get(cookie, "/reports/outreach")).text();
      assert.match(outreachPage, /Waiting for content/);
      assert.match(outreachPage, new RegExp(`${mine} creator`), "the waiting list shows the own brand's creator");
      assert.doesNotMatch(outreachPage, new RegExp(`${theirs} creator`), "the waiting list never shows the other brand's creator");
      assert.doesNotMatch(outreachPage, /1 Street|78701/, "the waiting list never shows an address");
    } finally {
      await db.giftOrder.updateMany({ where: { id: { in: [me.giftId, other.giftId] } }, data: { shippedAt: null } });
    }
    const rankingPage = await (await get(cookie, "/influencers/ranking?period=this-quarter&sort=perDollar")).text();
    assert.doesNotMatch(rankingPage, new RegExp(`${theirs} creator`), "the ranking page never lists the other brand's creator");
    // The scheduler endpoint needs its secret, cookie or not.
    assert.equal((await get(cookie, "/api/cron/automations")).status, 401);
    assert.equal((await get(cookie, "/api/cron/weekly-summary")).status, 401);
    // The content library lists the own brand's files and never the other brand's.
    const library = await (await get(cookie, "/content?files=all")).text();
    assert.match(library, new RegExp(`${mine}-reel\\.mp4`), "the library lists the own brand's file");
    assert.doesNotMatch(library, new RegExp(`${theirs}-reel\\.mp4`), "the library never lists the other brand's file");
    // The Amazon report counts the own brand's links and never the other brand's.
    const amazon = await (await get(cookie, "/reports/amazon")).text();
    if (amazonTools) assert.match(amazon, new RegExp(`${mine} creator`), "the Amazon report lists the own brand's creator");
    assert.doesNotMatch(amazon, new RegExp(`${theirs} creator`), "the Amazon report never lists the other brand's creator");
    assert.doesNotMatch(amazon, new RegExp(theirs === "ridhi" ? ">111<" : ">222<"), "nor the other brand's clicks");
    // The test copy's local file store does not exist in a production build, signed address or not.
    assert.equal((await fetch(`${BASE}/api/content-store/content/${theirs}/x/asset/${theirs}-reel.mp4?m=GET&exp=9999999999&size=0&type=video%2Fmp4&dl=&sig=forged`)).status, 404);
    // Without bucket keys, a creator's upload link says uploads are not on yet instead of taking files,
    // except for a brand with its own shared Dropbox links (Ridhi, 10 Dec 2026), which shows those.
    const uploadPage = await fetch(`${BASE}/upload/${other.uploadToken}`);
    assert.equal(uploadPage.status, 200);
    assert.match(await uploadPage.text(), theirs === "ridhi" ? /Upload photos[\s\S]*Upload videos/ : /Uploads are not switched on yet/);

    // The public health check reveals nothing but up or down.
    assert.deepEqual(Object.keys(await (await fetch(`${BASE}/health`)).json()).sort(), ["database", "status"]);

    // Forged Server Actions against the other brand's records change nothing.
    const ids = actionIds();
    for (const name of ["updateCreatorStatus", "decideGift", "approveGiftItems", "markDelivered", "setInfluencerArchived", "reviewContent", "archiveContent", "saveAttributionLink", "archiveAttributionLink", "uploadBusinessReport", "sendToAmazon", "previewForAmazon", "inviteBackToCampaign", "applyTidyUp", "undoTidy", "saveCreatorInsight", "refreshPublicNumbers", "deleteCampaign", "setCampaignArchived", "checkMarketplaceFieldsAction", "saveConnectionsMonth", "suggestConnectionsMatch", "saveAmazonCreatorDetails", "searchAttributionCreators", "linkAttributionName", "markNotCreator", "uploadAttributionProducts", "removeAttributionUpload", "uploadAttributionReport", "uploadConnectionsFile", "linkConnectionsName", "markConnectionsNotCreator", "searchConnectionsCreators", "getCreatorCard", "previewCreatorBinAction", "previewCampaignBinAction", "setCreatorBinnedAction", "saveStatusNoteAction", "previewCreatorLink"]) {
      assert.ok(ids.has(name), `action id for ${name} found in the build`);
    }
    const before = {
      creator: await db.campaignCreator.findUniqueOrThrow({ where: { id: other.creatorId } }),
      gift: await db.giftOrder.findUniqueOrThrow({ where: { id: other.giftId } }),
      asset: await db.contentAsset.findUniqueOrThrow({ where: { id: other.assetId } }),
      otherSales: await db.productMonthlySales.count({ where: { brandId: theirs } }),
      activity: await db.activity.count(),
      links: await db.campaignCreator.count(),
      insights: await db.creatorInsight.count(),
      publicPosts: await db.profilePost.count(),
    };
    await callAction(cookie, ids.get("updateCreatorStatus")!, [other.creatorId, "completed"]);
    // Invite back: into the other brand's campaign, and the other brand's creator into an own campaign.
    await callAction(cookie, ids.get("inviteBackToCampaign")!, [other.campaignId, [me.influencerId, other.influencerId]]);
    await callAction(cookie, ids.get("inviteBackToCampaign")!, [me.campaignId, [other.influencerId]]);
    // The tidy-up is for admins only: a marketer's forged call parks nobody, in either brand, and opens no tidy-up.
    await callAction(cookie, ids.get("applyTidyUp")!, [{ days: 30, group: "selection", action: "park", ids: [other.creatorId, me.creatorId], tidyUpId: null }]);
    await callAction(cookie, ids.get("undoTidy")!, ["forged"]);
    await callAction(cookie, ids.get("saveAttributionLink")!, [other.creatorId, "https://www.amazon.com/dp/B0FORGED01?maas=m_forged&ref_=aa_maas", "forged"]);
    await callAction(cookie, ids.get("archiveAttributionLink")!, [other.linkId]);
    await callAction(cookie, ids.get("previewForAmazon")!, [other.giftId]);
    await callAction(cookie, ids.get("sendToAmazon")!, [other.giftId]);
    // A marketer naming the other brand still imports into their own: the account's brand wins.
    // (In the action wire format a leading "$" is escaped as "$$", as React's encodeReply does.)
    await callAction(cookie, ids.get("uploadBusinessReport")!, [{ brandId: theirs, rows: [["(Child) ASIN", "Units Ordered", "Ordered Product Sales"], ["B0FORGED01", "5", "$$50"]], fileName: "forged.csv", month: "2026-09" }]);
    await callAction(cookie, ids.get("reviewContent")!, [other.assetId, "approve", ""]);
    await callAction(cookie, ids.get("archiveContent")!, [other.assetId]);
    await callAction(cookie, ids.get("decideGift")!, [other.giftId, "cancel"]);
    // Approving the other brand's gift item by item (its gift id is the item key of a gift with no item rows).
    await callAction(cookie, ids.get("approveGiftItems")!, [other.giftId, { [other.giftId]: true }]);
    await callAction(cookie, ids.get("markDelivered")!, [other.giftId]);
    await callAction(cookie, ids.get("setInfluencerArchived")!, [other.influencerId, true]);
    // The bin on the Creators and Campaigns rows (9 Dec 2026): the question asked first names nothing of the other brand,
    // and binning their creator is refused.
    for (const [action, id] of [["previewCreatorBinAction", other.influencerId], ["previewCampaignBinAction", other.campaignId]]) {
      assert.doesNotMatch(await (await callAction(cookie, ids.get(action)!, [id])).text(), new RegExp(`${theirs} (creator|campaign)|gift order`), `${action} tells nothing about the other brand`);
    }
    assert.match(await (await callAction(cookie, ids.get("previewCreatorBinAction")!, [me.influencerId])).text(), /gift order/, "the own brand's creator gets the question with its counts");
    await callAction(cookie, ids.get("setCreatorBinnedAction")!, [other.influencerId, true]);
    // The Status column's own note (9 Dec 2026): writing one on the other brand's creator, or a forged shape, is refused.
    await callAction(cookie, ids.get("saveStatusNoteAction")!, [other.creatorId, "forged note"]);
    await callAction(cookie, ids.get("saveStatusNoteAction")!, [{ id: other.creatorId }, 12345]);
    // Reading a pasted link on the Add creator form (9 Dec 2026): the other brand's creator is never named or linked.
    const otherLink = await (await callAction(cookie, ids.get("previewCreatorLink")!, [`https://www.instagram.com/${theirs}_creator/`])).text();
    assert.doesNotMatch(otherLink, new RegExp(`${theirs} creator|${other.influencerId}`), "previewCreatorLink tells nothing about the other brand's creator");
    await callAction(cookie, ids.get("previewCreatorLink")!, [{ url: "forged" }]);
    if (mine === "ridhi") assert.match(await (await callAction(cookie, ids.get("previewCreatorLink")!, [`https://www.instagram.com/${mine}_creator/`])).text(), new RegExp(me.influencerId), "the own brand's creator is linked");
    // Creator-supplied numbers and a refresh of public numbers aimed at the other brand's profile.
    await callAction(cookie, ids.get("saveCreatorInsight")!, [other.profileId, { reach7d: "100", reach30d: "9999", profileViews30d: "5", usAudiencePct: "50", evidence: "forged", note: "forged", asOf: "2026-10-01" }]);
    await callAction(cookie, ids.get("refreshPublicNumbers")!, [other.profileId]);
    // Deleting or archiving the other brand's campaign.
    await callAction(cookie, ids.get("deleteCampaign")!, [other.campaignId]);
    await callAction(cookie, ids.get("setCampaignArchived")!, [other.campaignId, true]);
    // The Creator Marketplace field check is for admins only.
    const fieldCheck = await callAction(cookie, ids.get("checkMarketplaceFieldsAction")!, []);
    assert.match(await fieldCheck.text(), /Only an admin can check the Creator Marketplace fields/);
    // Creator Connections: a month typed in for the other brand, or for the other brand's creator under the own brand,
    // and the other brand's creator's Amazon tier are all refused; the match never suggests the other brand's creator.
    await callAction(cookie, ids.get("saveConnectionsMonth")!, [{ brandId: theirs, month: "2026-10", amazonCreatorName: "forged storefront", influencerId: other.influencerId, orders: "5", salesUsd: "50" }]);
    await callAction(cookie, ids.get("saveConnectionsMonth")!, [{ brandId: theirs, month: "2026-10", amazonCreatorName: "forged storefront", influencerId: null, orders: "5" }]);
    await callAction(cookie, ids.get("saveConnectionsMonth")!, [{ brandId: mine, month: "2026-10", amazonCreatorName: "forged storefront", influencerId: other.influencerId, orders: "5" }]);
    await callAction(cookie, ids.get("saveConnectionsMonth")!, ["forged"]);
    await callAction(cookie, ids.get("saveAmazonCreatorDetails")!, [other.influencerId, { tier: "forged", gmvUsd: "999", asOf: "2026-11-01" }]);
    for (const brandId of [theirs, mine]) {
      const suggested = await (await callAction(cookie, ids.get("suggestConnectionsMatch")!, [{ brandId, name: `${theirs} creator` }])).text();
      assert.doesNotMatch(suggested, new RegExp(`${theirs} creator`), `the match for brand ${brandId} never offers the other brand's creator`);
    }
    // Amazon Attribution names: linking the other brand's name or creator, marking the other brand's name, a Products
    // file for the other brand's campaign, and a creator search under the other brand are all refused or narrowed to the own brand.
    await callAction(cookie, ids.get("linkAttributionName")!, [{ brandId: theirs, campaignCreatorId: other.creatorId, name: `${theirs} campaign name` }]);
    await callAction(cookie, ids.get("linkAttributionName")!, [{ brandId: mine, campaignCreatorId: other.creatorId, name: `${mine} campaign name` }]);
    await callAction(cookie, ids.get("linkAttributionName")!, [{ brandId: mine, campaignCreatorId: me.creatorId, name: `${theirs} campaign name` }]);
    await callAction(cookie, ids.get("markNotCreator")!, [{ brandId: theirs, name: `${theirs} campaign name`, marked: true }]);
    await callAction(cookie, ids.get("uploadAttributionProducts")!, [{ brandId: theirs, name: `${theirs}-adgroup`, from: "2026-11-01", to: "2026-11-30", fileName: "forged.csv", rows: [["Product", "SKU/ASIN", "Total purchases", "Total product sales"], ["Forged", "B0FORGED02", "5", "$$50"]] }]);
    // An Ad groups file said to come from the other brand's campaign is refused (with either brand named), and nothing is saved.
    const forgedAdGroups = [["Ad group", "Click-throughs", "Total purchases", "Total product sales"], ["forged-adgroup", "5", "1", "$$10"]];
    for (const brandId of [theirs, mine]) {
      await callAction(cookie, ids.get("uploadAttributionReport")!, [{ brandId, rows: forgedAdGroups, fileName: "forged-adgroups.csv", from: "2026-11-01", to: "2026-11-30", parent: `${theirs} campaign name` }]);
    }
    assert.equal(await db.reportImport.count({ where: { fileName: "forged-adgroups.csv" } }), 0, "an Ad groups file is never saved under the other brand's campaign");
    // Removing the other brand's Attribution upload (Recent imports) is refused: its upload and figures stay.
    const theirUpload = await db.reportImport.findFirstOrThrow({ where: { brandId: theirs, fileName: `${theirs}.csv` } });
    await callAction(cookie, ids.get("removeAttributionUpload")!, [theirUpload.id]);
    for (const brandId of [theirs, mine]) {
      const found = await (await callAction(cookie, ids.get("searchAttributionCreators")!, [{ brandId, query: theirs }])).text();
      assert.doesNotMatch(found, new RegExp(`${theirs} creator`), `the creator search for brand ${brandId} never offers the other brand's creator`);
    }
    // A forged call with the wrong shape must not crash the action or write anything.
    // Creator Connections uploads: a file for the other brand, linking or marking the other brand's name (or an own name
    // to the other brand's creator), removing the other brand's uploads, and a creator search under the other brand
    // are all refused or narrowed to the own brand.
    const forgedConnections = [["Campaign Name", "Creator Name", "Content Link"], ["forged cc campaign", "forged cc name", "https://www.instagram.com/p/forgedccpost/"]];
    await callAction(cookie, ids.get("uploadConnectionsFile")!, [{ brandId: theirs, rows: forgedConnections, fileName: "forged-cc.csv" }]);
    await callAction(cookie, ids.get("linkConnectionsName")!, [{ brandId: theirs, name: `${theirs} unlinked cc`, influencerId: other.influencerId }]);
    await callAction(cookie, ids.get("linkConnectionsName")!, [{ brandId: mine, name: `${theirs} unlinked cc`, influencerId: me.influencerId }]);
    await callAction(cookie, ids.get("linkConnectionsName")!, [{ brandId: mine, name: `${mine} unlinked cc`, influencerId: other.influencerId }]);
    await callAction(cookie, ids.get("markConnectionsNotCreator")!, [{ brandId: theirs, name: `${theirs} unlinked cc`, marked: true }]);
    await callAction(cookie, ids.get("markConnectionsNotCreator")!, [{ brandId: mine, name: `${theirs} unlinked cc`, marked: true }]);
    await callAction(cookie, ids.get("removeAttributionUpload")!, [other.ccImportId]);
    await callAction(cookie, ids.get("removeAttributionUpload")!, [other.ccContentImportId]);
    for (const brandId of [theirs, mine]) {
      const found = await (await callAction(cookie, ids.get("searchConnectionsCreators")!, [{ brandId, query: theirs }])).text();
      assert.doesNotMatch(found, new RegExp(`${theirs} creator`), `the Creator Connections creator search for brand ${brandId} never offers the other brand's creator`);
    }
    // The creator card shows the own creator's content links, and never the other brand's.
    const ownCard = await (await callAction(cookie, ids.get("getCreatorCard")!, [me.influencerId])).text();
    assert.match(ownCard, new RegExp(`${mine}ccpost`), "the own creator's card lists their Creator Connections content link");
    assert.doesNotMatch(ownCard, new RegExp(`${theirs}ccpost|${theirs}unlinkedpost`), "never the other brand's");
    assert.doesNotMatch(await (await callAction(cookie, ids.get("getCreatorCard")!, [other.influencerId])).text(), new RegExp(`${theirs}ccpost`), "the other brand's creator card is not opened");
    await callAction(cookie, ids.get("saveCreatorInsight")!, [other.profileId, 12345]);
    const afterwards = {
      creator: await db.campaignCreator.findUniqueOrThrow({ where: { id: other.creatorId } }),
      gift: await db.giftOrder.findUniqueOrThrow({ where: { id: other.giftId } }),
      influencer: await db.influencer.findUniqueOrThrow({ where: { id: other.influencerId } }),
      asset: await db.contentAsset.findUniqueOrThrow({ where: { id: other.assetId } }),
      link: await db.attributionLink.findUniqueOrThrow({ where: { id: other.linkId } }),
      otherSales: await db.productMonthlySales.count({ where: { brandId: theirs } }),
      activity: await db.activity.count(),
      links: await db.campaignCreator.count(),
      insights: await db.creatorInsight.count(),
      publicPosts: await db.profilePost.count(),
    };
    assert.equal(afterwards.insights, before.insights, "no creator numbers saved on the other brand's profile by a forged call");
    assert.equal(await db.creatorConnectionsMonth.count({ where: { amazonCreatorName: "forged storefront" } }), 0, "no Creator Connections month saved by a forged call");
    assert.equal(afterwards.influencer.amazonTier, null, "the other brand's creator's Amazon tier not changed by a forged call");
    assert.equal(afterwards.influencer.archived, false, "the other brand's creator not moved to the Bin by a forged call");
    assert.equal(afterwards.publicPosts, before.publicPosts, "no public posts written for the other brand's profile");
    assert.equal(afterwards.links, before.links, "nobody invited into or out of the other brand by a forged call");
    assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: other.campaignId } })).status, "active", "the other brand's campaign neither deleted nor archived by a forged call");
    assert.equal(await db.tidyUp.count(), 0, "no tidy-up opened by a marketer's forged call");
    assert.equal(await db.attributionLink.count({ where: { maas: "m_forged" } }), 0, "no link saved on the other brand's creator");
    assert.equal(afterwards.link.archived, false, "the other brand's link not removed by a forged call");
    assert.equal(afterwards.otherSales, before.otherSales, "nothing imported into the other brand");
    assert.equal(await db.attributionLink.count({ where: { adGroupName: { contains: "campaign name" } } }), 0, "no Attribution name linked by a forged call");
    assert.equal(await db.attributionNotCreator.count(), 0, "no name marked Not a creator by a forged call");
    assert.equal(await db.reportImport.count({ where: { fileName: "forged-cc.csv" } }), 0, "no Creator Connections file saved for the other brand by a forged call");
    assert.equal(await db.creatorConnectionsContent.count({ where: { creatorKey: "forgedccname" } }), 0, "nor its links");
    assert.equal(await db.creatorConnectionsName.count({ where: { OR: [{ notCreator: true }, { creatorKey: { contains: "unlinkedcc" } }] } }), 0, "no Creator Connections name linked or marked by a forged call");
    for (const id of [other.ccImportId, other.ccContentImportId]) assert.ok(await db.reportImport.findUnique({ where: { id } }), "the other brand's Creator Connections uploads not removed by a forged call");
    assert.equal(await db.creatorConnectionsDay.count({ where: { importId: other.ccImportId } }), 1, "nor their day rows");
    assert.equal(await db.creatorConnectionsContent.count({ where: { importId: other.ccContentImportId } }), 2, "nor their content links");
    assert.equal(await db.attributionProductStat.count(), 0, "no Products file saved by a forged call");
    assert.ok(await db.reportImport.findUnique({ where: { id: theirUpload.id } }), "the other brand's upload not removed by a forged call");
    assert.equal(await db.attributionStat.count({ where: { importId: theirUpload.id } }), 1, "nor its figures");
    assert.equal(await db.productMonthlySales.count({ where: { brandId: mine, childAsin: "B0FORGED01" } }), 1, "the upload went to the own brand");
    await db.productMonthlySales.deleteMany({ where: { childAsin: "B0FORGED01" } });
    assert.equal(afterwards.asset.status, before.asset.status, "file not approved by a forged call");
    assert.equal(afterwards.asset.archived, false, "file not removed by a forged call");
    assert.equal(afterwards.creator.status, before.creator.status, "status unchanged by a forged call");
    assert.equal(afterwards.creator.statusNote, null, "no status note written on the other brand's creator by a forged call");
    assert.equal(afterwards.gift.status, before.gift.status, "gift unchanged by a forged call");
    assert.equal(afterwards.gift.mcfSentAt, null, "the other brand's gift not sent to Amazon by a forged call");
    assert.equal(afterwards.influencer.archived, false, "creator not archived by a forged call");
    // The one write that is allowed (the own-brand import) logs one line; nothing else did.
    assert.equal(afterwards.activity, before.activity + 1, "no activity written by forged calls");

    // A removed tag of the other brand cannot be taken over by saving it on an own creator: it stays with its creator and its history.
    await db.attributionLink.update({ where: { id: other.linkId }, data: { archived: true } });
    await callAction(cookie, ids.get("saveAttributionLink")!, [me.creatorId, `https://www.amazon.com/dp/B0ISOLATION?maas=m_${theirs}&ref_=aa_maas`, "takeover"]);
    const kept = await db.attributionLink.findUniqueOrThrow({ where: { id: other.linkId } });
    assert.equal(kept.campaignCreatorId, other.creatorId, "the other brand's removed tag stays with its creator");
    assert.equal(kept.archived, true);
    await db.attributionLink.update({ where: { id: other.linkId }, data: { archived: false } });

    // The same call against an own profile does work, so the test is not passing by accident.
    await callAction(cookie, ids.get("saveCreatorInsight")!, [me.profileId, { reach7d: "", reach30d: "12,400", profileViews30d: "", usAudiencePct: "84", evidence: "screenshot", note: "", asOf: "2026-10-20" }]);
    const ownInsight = await db.creatorInsight.findFirstOrThrow({ where: { socialProfileId: me.profileId } });
    const meUser = await db.user.findUniqueOrThrow({ where: { email: me.user.email } });
    assert.deepEqual([ownInsight.reach30d, ownInsight.usAudiencePct, ownInsight.addedById], [12_400, 84, meUser.id]);
    assert.equal(await db.creatorInsight.count({ where: { socialProfileId: other.profileId, evidence: "forged" } }), 0);

    // Typing an own creator's month and Amazon tier works, so the refusals above are not passing by accident.
    await callAction(cookie, ids.get("saveConnectionsMonth")!, [{ month: "2026-10", amazonCreatorName: "own storefront", influencerId: me.influencerId, orders: "2", salesUsd: "40" }]);
    const ownMonth = await db.creatorConnectionsMonth.findFirstOrThrow({ where: { amazonCreatorName: "own storefront" } });
    assert.deepEqual([ownMonth.brandId, ownMonth.influencerId, ownMonth.campaignCreatorId, ownMonth.orders], [mine, me.influencerId, me.creatorId, 2]);
    await db.creatorConnectionsMonth.delete({ where: { id: ownMonth.id } });
    await callAction(cookie, ids.get("saveAmazonCreatorDetails")!, [me.influencerId, { tier: "gold", gmvUsd: "2500", asOf: "2026-11-02" }]);
    const ownAmazon = await db.influencer.findUniqueOrThrow({ where: { id: me.influencerId } });
    assert.deepEqual([ownAmazon.amazonTier, ownAmazon.amazonMonthlyGmvUsd?.toNumber(), ownAmazon.amazonGmvAsOf?.toISOString()], ["gold", 2500, "2026-11-02T00:00:00.000Z"]);
    if (amazonTools) assert.match(await (await get(cookie, `/influencers/${me.influencerId}`)).text(), /As of Nov 2, 2026/, "the creator page shows the as-of date");
    await db.influencer.update({ where: { id: me.influencerId }, data: { amazonTier: null, amazonMonthlyGmvUsd: null, amazonGmvAsOf: null } });

    // Linking the own brand's Creator Connections name to the own creator works, so the refusals above are not passing by accident.
    await callAction(cookie, ids.get("linkConnectionsName")!, [{ brandId: mine, name: `${mine} unlinked cc`, influencerId: me.influencerId }]);
    const ccLinked = await db.creatorConnectionsName.findFirstOrThrow({ where: { brandId: mine, creatorKey: ccKey(`${mine} unlinked cc`) } });
    assert.equal(ccLinked.influencerId, me.influencerId, "the own name is linked to the own creator");
    await db.creatorConnectionsName.delete({ where: { id: ccLinked.id } });

    // Marking and linking the own brand's name works, so the refusals above are not passing by accident.
    await callAction(cookie, ids.get("markNotCreator")!, [{ brandId: theirs, name: `${mine} campaign name`, marked: true }]);
    const mark = await db.attributionNotCreator.findFirstOrThrow({ where: { name: `${mine} campaign name` } });
    assert.equal(mark.brandId, mine, "a marker naming the other brand still marks in the own brand");
    // The creator's own tag link (an ad group) already counts that day: the person is told and must choose Link anyway.
    const warned = await (await callAction(cookie, ids.get("linkAttributionName")!, [{ brandId: mine, campaignCreatorId: me.creatorId, name: `${mine} campaign name` }])).text();
    assert.match(warned, /alreadyCounted/, "linking a campaign over the creator's ad group asks first");
    assert.equal(await db.attributionLink.count({ where: { adGroupName: `${mine} campaign name` } }), 0, "nothing linked before the person chooses");
    await callAction(cookie, ids.get("linkAttributionName")!, [{ brandId: mine, campaignCreatorId: me.creatorId, name: `${mine} campaign name`, countBoth: true }]);
    const named = await db.attributionLink.findFirstOrThrow({ where: { adGroupName: `${mine} campaign name` } });
    assert.deepEqual([named.campaignCreatorId, named.url, named.maas], [me.creatorId, null, null], "a link with the name only");
    assert.equal(await db.attributionStat.count({ where: { linkId: named.id, purchases: 2 } }), 1, "the uploaded figures came with it");
    assert.notEqual((await db.attributionNotCreator.findUniqueOrThrow({ where: { id: mark.id } })).removedAt, null, "a linked name is no longer Not a creator");
    await db.attributionStat.deleteMany({ where: { linkId: named.id } });
    await db.attributionLink.delete({ where: { id: named.id } });
    await db.attributionNotCreator.deleteMany({});

    // The same forged call against an own record does work, so the test is not passing by accident.
    await callAction(cookie, ids.get("updateCreatorStatus")!, [me.creatorId, "product_shipped"]);
    assert.equal((await db.campaignCreator.findUniqueOrThrow({ where: { id: me.creatorId } })).status, "product_shipped");

    console.log(`${mine} user, refused addresses:`, JSON.stringify(results));
  });
}
