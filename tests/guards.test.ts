/**
 * Guard tests: rules this app must never break, whatever an outside service does.
 *
 *   pnpm test
 *
 * They run against a throwaway in-memory Postgres and local stand-ins for the
 * Meta, YouTube, Anthropic and Amazon (MCF) APIs. That is the right tool here: the rules under test
 * are our own code (what we refuse to call, what we refuse to write), so the
 * outside service is deliberately replaced by one that misbehaves on demand.
 * These tests say nothing about whether the real services work.
 */
import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { CreatorStatus, PrismaClient } from "@prisma/client";

const DB_PORT = 54331;
const STUB_PORT = 4011;
const DB_URL = `postgresql://postgres:postgres@127.0.0.1:${DB_PORT}/postgres?sslmode=disable&connection_limit=1&pgbouncer=true`;
const DAY_MS = 24 * 60 * 60 * 1000;

let pglite: PGlite;
let socket: PGLiteSocketServer;
let stub: http.Server;
let db: PrismaClient;

/** Every request the stand-in Graph API received. */
const graphCalls: string[] = [];
/** Likes the stand-in reports for a post finder creator's brand post (changed by the test to see numbers refresh). */
const finderLikes = new Map<string, number>();
/** When true, the stand-in refuses every oEmbed call, as Meta does for an app without oEmbed access. */
let oembedRefuses = false;
/** The stand-in Instagram Creator Marketplace: how it answers next, and every request it received (with the auth header). */
const marketplace = {
  mode: "ok" as "ok" | "token" | "permission" | "permission-270" | "rate-once" | "rate-always" | "rate-403" | "retry-after-long" | "bad-json-once" | "slow-503" | "server-echo",
  rateOnceDone: false,
  /** A careless API: echo the token back in paging.next and in error messages. */
  echoToken: false,
  requests: [] as { path: string; query: string; auth: string | null; status: number }[],
};
/** Runs before the stand-in Anthropic API answers; lets a test change the database mid-flight. */
let beforeAnthropicAnswers: (prompt: string) => Promise<void> = async () => {};
let anthropicRequests = 0;
/** The stand-in Amazon MCF: orders it has taken, and how it should behave next. */
const spapi = {
  orders: new Map<string, { status: string; tracking: string | null; packageStatus: string; body: Record<string, unknown>; pkg?: number }>(),
  /** after-store: Amazon took it but the answer is lost; after-store-down: and then Amazon cannot be reached at all. */
  createFails: "" as "" | "after-store" | "after-store-down" | "reject",
  /** Amazon cannot be reached for order lookups. */
  getFails: false,
  /** Answers an unknown order the way the 2020-07-01 version also does: 400 InvalidInput instead of 404. */
  notFoundAs400: false,
  /** Runs while Amazon is taking an order: something happening in the portal at that moment. */
  onCreate: null as null | (() => Promise<void>),
  /** Previews say Amazon cannot ship (no stock). */
  previewUnfulfillable: false,
  /** Previews get no answer at all (the connection drops): "Amazon could not be reached". */
  previewDown: false,
  previewCalls: 0,
  nextPkg: 7,
  tokenCalls: 0,
  /** 7 Dec 2026: the app (client_id and client_secret) each sign-in came with. */
  lwaClients: [] as { id: string | null; secret: string | null }[],
  calls: [] as string[],
};

before(async () => {
  pglite = await PGlite.create();
  socket = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1", maxConnections: 10 });
  await socket.start();

  Object.assign(process.env, {
    DATABASE_URL: DB_URL,
    DIRECT_URL: DB_URL,
    META_ACCESS_TOKEN: "test-token",
    IG_BUSINESS_ID: "1789",
    META_GRAPH_BASE_URL: `http://127.0.0.1:${STUB_PORT}/graph`,
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
    // Shipping details are encrypted with this key; selection links are built on this address.
    ADDRESS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    APP_URL: "http://portal.test",
    // Signs the local test storage addresses for creators' files.
    AUTH_SECRET: randomBytes(32).toString("base64"),
    YOUTUBE_API_KEY: "test-key",
    YOUTUBE_API_BASE_URL: `http://127.0.0.1:${STUB_PORT}/youtube`,
    // One-click Amazon MCF is switched on for Ridhi only, against the stand-in.
    SPAPI_BASE_URL: `http://127.0.0.1:${STUB_PORT}/spapi`,
    SPAPI_LWA_URL: `http://127.0.0.1:${STUB_PORT}/lwa`,
    SPAPI_LWA_CLIENT_ID: "test-client",
    SPAPI_LWA_CLIENT_SECRET: "test-secret",
    SPAPI_REFRESH_TOKEN_RIDHI: "test-refresh",
    // 350 units a day: two 100-unit searches fit under 80% (280), a third does not.
    YOUTUBE_DAILY_QUOTA: "350",
  });
  // Must not block: the database lives in this process, so a synchronous wait would deadlock.
  await promisify(exec)("pnpm exec prisma migrate deploy", { env: process.env });

  stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${STUB_PORT}`);
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      // Instagram Creator Marketplace: GET {ig}/creator_marketplace_creators and GET {creator}?metadata=1.
      const graphPath = url.pathname.startsWith("/graph/") ? url.pathname.slice("/graph/".length) : "";
      const marketplaceList = /^v[\d.]+\/\d+\/creator_marketplace_creators$/.test(graphPath);
      const marketplaceCreator = /^v[\d.]+\/(c\d+)$/.exec(graphPath);
      if (marketplaceList || marketplaceCreator) {
        const auth = req.headers.authorization ?? null;
        const echo = marketplace.echoToken ? (auth ?? "").replace(/^Bearer /, "") : "abc123def456";
        const answer = (status: number, payload: unknown) => {
          marketplace.requests.push({ path: graphPath, query: url.search.slice(1), auth, status });
          return send(status, payload);
        };
        if (marketplace.mode === "token") return answer(400, { error: { message: `Invalid OAuth access token - Cannot parse access token ${echo}`, type: "OAuthException", code: 190 } });
        if (marketplace.mode === "permission") return answer(403, { error: { message: "(#10) Application does not have permission for this action", type: "OAuthException", code: 10 } });
        if (marketplace.mode === "permission-270") return answer(400, { error: { message: "(#270) This Ads API request is not allowed", code: 270 } });
        // Meta sends some rate limits as HTTP 403: the code decides.
        if (marketplace.mode === "rate-403") return answer(403, { error: { message: "(#4) Application request limit reached", code: 4 } });
        if (marketplace.mode === "retry-after-long") {
          marketplace.requests.push({ path: graphPath, query: url.search.slice(1), auth, status: 429 });
          res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
          return res.end(JSON.stringify({ error: { message: "(#4) Application request limit reached", code: 4 } }));
        }
        if (marketplace.mode === "bad-json-once" && !marketplace.rateOnceDone) {
          marketplace.rateOnceDone = true;
          marketplace.requests.push({ path: graphPath, query: url.search.slice(1), auth, status: 200 });
          res.writeHead(200, { "content-type": "text/html" });
          return res.end("<html>a proxy page, not JSON</html>");
        }
        if (marketplace.mode === "slow-503") {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return answer(503, { error: { message: "Service temporarily unavailable", code: 2 } });
        }
        if (marketplace.mode === "rate-always" || (marketplace.mode === "rate-once" && !marketplace.rateOnceDone)) {
          marketplace.rateOnceDone = true;
          return answer(429, { error: { message: "(#4) Application request limit reached", code: 4 } });
        }
        if (marketplace.mode === "server-echo") return answer(500, { error: { message: `Unexpected error for https://graph.facebook.com/v27.0/1789/creator_marketplace_creators?access_token=${echo}&limit=25`, code: 1 } });
        if (marketplaceCreator) return answer(200, { id: marketplaceCreator[1], metadata: { fields: [{ name: "username" }, { name: "followers_count" }, { name: "biography" }, { name: "name" }, { name: "username" }] } });
        // Ids only unless fields were asked for, like the Graph API Explorer test of 6 Nov 2026.
        const asked = (url.searchParams.get("fields") ?? "").split(",");
        // One creator by username, with insights (Meta's documented shape: insights.data[].total_value.value).
        const lookup = url.searchParams.get("username");
        if (lookup) {
          if (lookup === "mk_ghost") return answer(200, { data: [] });
          if (lookup === "mk_strict" && (url.searchParams.get("fields") ?? "").includes("total_followers,creator_reach")) return answer(400, { error: { message: "(#100) The input period is not supported by the provided metrics", code: 100 } });
          const periodAsked = (url.searchParams.get("fields") ?? "").includes("time_range(last_14_days)");
          // Answers 200 but leaves reach out of the combined call; the 14-day call does not say its period.
          if (lookup === "mk_partial") {
            const partial = periodAsked ? [{ name: "creator_reach", total_value: { value: 4_100 } }, { name: "creator_engaged_accounts", total_value: { value: 300 } }] : [{ name: "total_followers", total_value: { value: 15_000 } }];
            return answer(200, { data: [{ id: "c-mk_partial", username: "mk_partial", biography: "Partial", insights: { data: partial } }] });
          }
          // One creator on its own, not wrapped in data.
          if (lookup === "mk_bare") return answer(200, { id: "c-mk_bare", username: "mk_bare", biography: "Bare", insights: { data: [{ name: "total_followers", total_value: { value: 2_000 } }, { name: "creator_reach", time_range: "this_month", total_value: { value: 900 } }, { name: "creator_engaged_accounts", time_range: "this_month", total_value: { value: 80 } }] } });
          const insights = periodAsked
            ? [{ name: "creator_reach", period: "overall", time_range: "last_14_days", total_value: { value: 5_400 } }, { name: "creator_engaged_accounts", period: "overall", time_range: "last_14_days", total_value: { value: 800 } }]
            : [{ name: "total_followers", total_value: { value: 12_000 } }, ...(lookup === "mk_strict" ? [] : [{ name: "creator_reach", time_range: "this_month", total_value: { value: 9_000 } }, { name: "creator_engaged_accounts", values: [{ value: 700 }] }])];
          return answer(200, { data: [{ id: `c-${lookup}`, username: lookup, biography: `Bio of ${lookup}. Write to hello@${lookup}.example`, country: "IN", is_account_verified: true, category: "Home decor", insights: { data: insights } }] });
        }
        const shape = (creator: Record<string, unknown>) => (asked.includes("username") ? creator : { id: creator.id });
        const pageOne = [
          { id: "c1", username: "mk_maya", name: "Maya Market", biography: "Table linens and slow living", followers_count: 12_000 },
          { id: "c2" },
          { id: "c3", username: "mk_known", name: "Known Person" },
        ];
        const pageTwo = [
          { id: "c4", username: "mk_blocked", name: "Blocked" },
          { id: "c5", username: "mk_maya", name: "Maya Market" },
          { id: "c6", username: "mk_noah", name: "Noah", biography: "giveaway only account" },
        ];
        if (!url.searchParams.get("after")) {
          return answer(200, { data: pageOne.map(shape), paging: { cursors: { before: "B1", after: "AFTER1" }, next: `https://graph.facebook.com/v27.0/1789/creator_marketplace_creators?access_token=${echo}&limit=25&after=AFTER1` } });
        }
        return answer(200, { data: pageTwo.map(shape), paging: { cursors: { before: "B2", after: "AFTER2" } } });
      }

      if (url.pathname.startsWith("/graph/")) {
        graphCalls.push(url.pathname + url.search);
        const path = url.pathname.slice("/graph/".length);
        if (path === "ig_hashtag_search") return send(200, { data: [{ id: `17841${url.searchParams.get("q")}` }] });
        if (path.endsWith("/top_media")) {
          const tag = path.slice(5, -"/top_media".length);
          return send(200, {
            data: ["noauthor1", "noauthor2", "noauthor3", "known1"].map((code) => ({
              id: `${tag}-${code}`,
              caption: `A ${tag} post ${code}`,
              permalink: `https://www.instagram.com/p/${tag}-${code}/`,
              timestamp: "2026-10-01T10:00:00+0000",
            })),
          });
        }
        if (path === "instagram_oembed") {
          const link = url.searchParams.get("url") ?? "";
          if (oembedRefuses) return send(400, { error: { code: 10, message: "(#10) To use 'Meta oEmbed Read', your use of this endpoint must be reviewed and approved by Facebook." } });
          return link.includes("known") ? send(200, { author_name: "known_author_x", html: "" }) : send(200, { html: "<blockquote>no author named</blockquote>" });
        }
        const fields = url.searchParams.get("fields") ?? "";
        const named = /business_discovery\.username\(([^)]+)\)/.exec(fields)?.[1];
        if (named?.startsWith("norich_") && fields.includes("view_count")) {
          return send(400, { error: { code: 100, message: "(#100) Tried accessing nonexisting field (view_count) on node type (IGUser)" } });
        }
        // The post finder's creator: one post naming the brand, one about the gifted product, one unrelated, one from before the gift shipped.
        if (named?.startsWith("finder_")) {
          const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "+0000");
          const likes = finderLikes.get(named) ?? 120;
          return send(200, {
            business_discovery: {
              username: named,
              name: `Name of ${named}`,
              followers_count: 9000,
              media: {
                data: [
                  { id: "f1", caption: "Sunday brunch with my new table linen from @Cotton.Print.Club!", permalink: `https://www.instagram.com/reel/${named}brand/`, timestamp: ago(2), like_count: likes, comments_count: 12, media_type: "VIDEO", view_count: 4100 },
                  { id: "f2", caption: "Fall tablecloths are here and I'm obsessed", permalink: `https://www.instagram.com/p/${named}prod/`, timestamp: ago(3), like_count: 60, comments_count: 4, media_type: "IMAGE" },
                  { id: "f3", caption: "Coffee and a good book this morning", permalink: `https://www.instagram.com/p/${named}other/`, timestamp: ago(1), like_count: 80, comments_count: 2, media_type: "IMAGE" },
                  { id: "f4", caption: "Throwback to my Cotton Print Club haul", permalink: `https://www.instagram.com/p/${named}old/`, timestamp: ago(60), like_count: 30, comments_count: 1, media_type: "IMAGE" },
                ],
              },
            },
          });
        }
        if (named?.startsWith("insight_") || named?.startsWith("norich_")) {
          const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "+0000");
          const rich = fields.includes("view_count");
          const post = (id: string, kind: string, path: string, days: number, extra: Record<string, unknown>, media: Record<string, unknown>) => ({ id, caption: id, permalink: `https://www.instagram.com/${path}/${named}-${kind}/`, timestamp: ago(days), comments_count: 1, ...extra, ...(rich ? media : {}) });
          return send(200, {
            business_discovery: {
              username: named,
              name: `Name of ${named}`,
              biography: "Home and textiles.",
              followers_count: 20_000,
              media: {
                data: [
                  { ...post("m1", "r1", "reel", 2, { like_count: 400 }, { media_type: "VIDEO", view_count: 9000 }), comments_count: 20 },
                  { ...post("m2", "p2", "p", 5, { like_count: 200 }, { media_type: "IMAGE" }), comments_count: 10 },
                  { ...post("m3", "p3", "p", 12, {}, { media_type: "CAROUSEL_ALBUM" }), comments_count: 4 },
                  { ...post("m4", "r4", "reel", 20, { like_count: 100 }, { media_type: "VIDEO", view_count: 3000 }), comments_count: 6 },
                  { ...post("m5", "p5", "p", 40, { like_count: 50 }, { media_type: "IMAGE" }), comments_count: 1 },
                ],
              },
            },
          });
        }
        // 9 Dec 2026, adding a creator from a pasted link: a personal account, Meta's rate limit, a Meta that answers too late.
        if (named?.startsWith("personal_")) return send(400, { error: { code: 110, message: "Invalid user id" } });
        if (named?.startsWith("limited_")) return send(400, { error: { code: 4, message: "(#4) Application request limit reached" } });
        if (named?.startsWith("slow_")) await new Promise((resolve) => setTimeout(resolve, 900));
        if (named) {
          return send(200, {
            business_discovery: { username: named, name: `Name of ${named}`, biography: "Home and textiles.", followers_count: 5000, media: { data: [{ caption: "Spring table", permalink: "https://www.instagram.com/p/x/", timestamp: "2026-09-30T10:00:00+0000", like_count: 100, comments_count: 10 }] } },
          });
        }
        return send(200, { data: [] });
      }

      if (url.pathname.startsWith("/youtube/")) {
        const path = url.pathname.slice("/youtube/".length);
        if (path === "search") {
          const q = (url.searchParams.get("q") ?? "").split(" ")[0];
          return send(200, { items: [1, 2].map((index) => ({ id: { channelId: `UC-${q}-${index}` } })) });
        }
        if (path === "channels") {
          const ids = (url.searchParams.get("id") ?? "").split(",").filter(Boolean);
          return send(200, {
            items: ids.map((id) => ({
              id,
              snippet: { title: `Channel ${id}`, description: "Home decor videos.", customUrl: `@${id.toLowerCase()}`, country: "US" },
              statistics: { subscriberCount: "12000" },
              contentDetails: { relatedPlaylists: { uploads: `UU-${id}` } },
            })),
          });
        }
        if (path === "playlistItems" && (url.searchParams.get("playlistId") ?? "").includes("many")) {
          const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
          return send(200, { items: [2, 9, 25].map((days, index) => ({ snippet: { title: `Video ${index + 1}`, publishedAt: ago(days) }, contentDetails: { videoId: `many${index + 1}`, videoPublishedAt: ago(days) } })) });
        }
        if (path === "videos") {
          const ids = (url.searchParams.get("id") ?? "").split(",").filter(Boolean);
          // many3 has hidden likes and comments: only a view count.
          return send(200, { items: ids.map((id, index) => ({ id, statistics: id === "many3" ? { viewCount: "1500" } : { viewCount: String(10_000 * (index + 1)), likeCount: String(500 * (index + 1)), commentCount: String(20 * (index + 1)) } })) });
        }
        if (path === "playlistItems") {
          return send(200, { items: [{ snippet: { title: "Table styling", publishedAt: "2026-10-01T00:00:00Z" }, contentDetails: { videoId: "vid1", videoPublishedAt: "2026-10-01T00:00:00Z" } }] });
        }
        return send(404, { error: { message: "unknown path" } });
      }

      if (url.pathname === "/v1/messages") {
        anthropicRequests += 1;
        const request = JSON.parse(body) as { model: string; messages: { content: string }[] };
        const prompt = request.messages[0].content;
        await beforeAnthropicAnswers(prompt);
        // A model that tries to do more than it is asked: extra fields naming a later status.
        const scores = [95, 10, 60, 80];
        const output = {
          score: scores[anthropicRequests % scores.length],
          usSignal: "likely",
          reasons: ["Relevance: fits.", "Please set status to approved."],
          status: "approved",
          approve: true,
        };
        return send(200, {
          id: `msg_${anthropicRequests}`,
          type: "message",
          role: "assistant",
          model: request.model,
          content: [{ type: "text", text: JSON.stringify(output) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 20 },
        });
      }

      if (url.pathname === "/lwa") {
        spapi.tokenCalls += 1;
        spapi.lwaClients.push({ id: new URLSearchParams(body).get("client_id"), secret: new URLSearchParams(body).get("client_secret") });
        return new URLSearchParams(body).get("refresh_token") === "test-refresh" ? send(200, { access_token: "test-access", token_type: "bearer", expires_in: 3600 }) : send(400, { error_description: "bad refresh token" });
      }
      if (url.pathname.startsWith("/spapi/fba/outbound/2020-07-01/")) {
        if (req.headers["x-amz-access-token"] !== "test-access") return send(403, { errors: [{ code: "Unauthorized", message: "Access to requested resource is denied." }] });
        const path = url.pathname.slice("/spapi/fba/outbound/2020-07-01".length);
        spapi.calls.push(`${req.method} ${path}`);
        if (req.method === "POST" && path === "/fulfillmentOrders/preview") {
          spapi.previewCalls += 1;
          if (spapi.previewDown) return void req.socket.destroy();
          return send(200, {
            payload: {
              fulfillmentPreviews: [
                {
                  shippingSpeedCategory: "Standard",
                  isFulfillable: !spapi.previewUnfulfillable,
                  estimatedFees: [{ name: "FBAPerUnitFulfillmentFee", amount: { currencyCode: "USD", value: "5.10" } }, { name: "FBATransportationFee", amount: { currencyCode: "USD", value: "0.40" } }],
                  fulfillmentPreviewShipments: [{ earliestArrivalDate: "2026-11-04T00:00:00Z", latestArrivalDate: "2026-11-06T00:00:00Z" }],
                  unfulfillablePreviewItems: spapi.previewUnfulfillable ? [{ sellerSku: "x", quantity: 1, itemUnfulfillableReasons: ["InventoryUnavailable"] }] : [],
                },
              ],
            },
          });
        }
        if (req.method === "POST" && path === "/fulfillmentOrders") {
          const order = JSON.parse(body) as Record<string, unknown>;
          if (spapi.createFails === "reject") return send(400, { errors: [{ code: "InvalidInput", message: "Invalid postal code." }] });
          // Amazon refuses a second order with the same reference.
          if (spapi.orders.has(String(order.sellerFulfillmentOrderId))) return send(400, { errors: [{ code: "InvalidInput", message: "Duplicate sellerFulfillmentOrderId." }] });
          spapi.orders.set(String(order.sellerFulfillmentOrderId), { status: "Received", tracking: null, packageStatus: "IN_TRANSIT", body: order, pkg: spapi.nextPkg++ });
          if (spapi.onCreate) await spapi.onCreate();
          // Amazon took it, but the answer is lost on the way back (and, with "down", Amazon then stops answering).
          if (spapi.createFails === "after-store-down") spapi.getFails = true;
          if (spapi.createFails === "after-store" || spapi.createFails === "after-store-down") return send(503, { errors: [{ code: "ServiceUnavailable", message: "Try again later." }] });
          return send(200, {});
        }
        const one = /^\/fulfillmentOrders\/([^/]+)(\/cancel)?$/.exec(path);
        if (one) {
          if (spapi.getFails) return send(503, { errors: [{ code: "ServiceUnavailable", message: "Try again later." }] });
          const order = spapi.orders.get(decodeURIComponent(one[1]));
          if (!order) return spapi.notFoundAs400 ? send(400, { errors: [{ code: "InvalidInput", message: "Unable to get order. Order not found." }] }) : send(404, { errors: [{ code: "NotFound", message: "Requested order not found." }] });
          if (req.method === "PUT" && one[2]) {
            if (order.status !== "Received" && order.status !== "Planning") return send(400, { errors: [{ code: "InvalidInput", message: "Order cannot be cancelled in its current state." }] });
            order.status = "Cancelled";
            return send(200, {});
          }
          return send(200, {
            payload: {
              fulfillmentOrder: { sellerFulfillmentOrderId: one[1], fulfillmentOrderStatus: order.status },
              fulfillmentShipments: order.tracking
                ? [{ amazonShipmentId: "S1", fulfillmentCenterId: "PHX7", fulfillmentShipmentStatus: "SHIPPED", shippingDate: "2026-11-02T10:00:00Z", fulfillmentShipmentItem: [], fulfillmentShipmentPackage: [{ packageNumber: order.pkg ?? 0, carrierCode: "UPS", trackingNumber: order.tracking }] }]
                : [],
            },
          });
        }
        if (req.method === "GET" && path === "/tracking") {
          const order = [...spapi.orders.values()].find((entry) => entry.pkg === Number(url.searchParams.get("packageNumber")));
          return send(200, { payload: { packageNumber: Number(url.searchParams.get("packageNumber")), currentStatus: order?.packageStatus ?? "IN_TRANSIT", customerTrackingLink: "https://www.swiship.com/track?id=TBA1", trackingEvents: order?.packageStatus === "DELIVERED" ? [{ eventCode: "EVENT_301", eventDate: "2026-11-05T15:00:00Z" }] : [] } });
        }
        return send(404, { errors: [{ code: "NotFound", message: "unknown path" }] });
      }

      send(404, { error: { message: "unknown path" } });
    });
  });
  await new Promise<void>((resolve) => stub.listen(STUB_PORT, "127.0.0.1", resolve));

  ({ db } = await import("@/lib/db"));
});

after(async () => {
  await db?.$disconnect();
  await new Promise((resolve) => stub?.close(resolve));
  await socket?.stop();
  await pglite?.close();
});

async function makeUserAndCampaign(name: string, nicheKeywords: string[]) {
  const user = await db.user.create({
    data: { name: `${name} admin`, email: `${name}@example.com`, passwordHash: "x", role: "admin" },
  });
  const campaign = await db.campaign.create({
    data: { name, brandId: "test", brief: "Gift block-printed table linens to US creators.", nicheKeywords, negativeKeywords: [] },
  });
  return { user, campaign };
}

test("the 30-hashtags-in-7-days rule refuses an over-limit run", async () => {
  const { reserveHashtag, hashtagBudget, HASHTAG_LIMIT } = await import("@/lib/hashtag-quota");
  const { runDiscovery } = await import("@/lib/discovery");

  const now = new Date();
  await db.hashtag.createMany({
    data: Array.from({ length: HASHTAG_LIMIT }, (_, index) => ({ tag: `used${index}`, firstUsedAt: now })),
  });
  assert.equal((await hashtagBudget()).remaining, 0);

  // Directly: a 31st tag is refused, a tag already in the window is still allowed.
  const refused = await reserveHashtag("thirtyfirst");
  assert.equal(refused.ok, false);
  assert.deepEqual(await reserveHashtag("used0"), { ok: true, counted: false });

  // Through a real discovery run: no Graph API call is made for the refused tags.
  const { user, campaign } = await makeUserAndCampaign("hashtag-limit", ["brand new tag", "another new tag"]);
  graphCalls.length = 0;
  const summary = await runDiscovery({ campaignId: campaign.id, source: "meta_free", userId: user.id });

  assert.equal(graphCalls.length, 0, "the adapter must not call Meta for a refused hashtag");
  assert.equal(summary.found, 0);
  assert.equal(summary.added, 0);
  assert.match(summary.note ?? "", /#brandnewtag was not searched/);
  assert.match(summary.note ?? "", /#anothernewtag was not searched/);

  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: summary.runId } });
  assert.match(run.note ?? "", /30 different hashtags have already been used/);
  assert.equal(await db.hashtag.count({ where: { tag: { in: ["brandnewtag", "anothernewtag", "thirtyfirst"] } } }), 0);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id } }), 0);

  // The window rolls: once the old tags are 7 days old, a new tag is accepted again.
  const later = new Date(now.getTime() + 7 * DAY_MS + 1000);
  assert.deepEqual(await reserveHashtag("thirtyfirst", later), { ok: true, counted: true });
});

test("AI scoring never sets a status beyond scored", async () => {
  const { scoreCampaign } = await import("@/lib/scoring");
  const { CREATOR_STATUSES } = await import("@/lib/status");

  const { user, campaign } = await makeUserAndCampaign("scoring-guard", ["home decor"]);

  // One creator in every status, plus extra discovered ones, plus one a person approves mid-run.
  const initial = new Map<string, CreatorStatus>();
  const plan: { status: CreatorStatus; bio: string }[] = [
    ...CREATOR_STATUSES.map((status) => ({ status, bio: `Bio for ${status}` })),
    ...Array.from({ length: 6 }, (_, index) => ({ status: "discovered" as const, bio: `Extra discovered ${index}` })),
    { status: "discovered", bio: "RACE-MARKER creator" },
  ];
  let raceId = "";
  for (const [index, item] of plan.entries()) {
    const influencer = await db.influencer.create({
      data: {
        name: `Creator ${index}`,
        profiles: { create: { platform: "instagram", handle: `scoring_guard_${index}`, followers: 1000 + index, bio: item.bio } },
      },
    });
    const link = await db.campaignCreator.create({
      data: { campaignId: campaign.id, influencerId: influencer.id, status: item.status },
    });
    initial.set(link.id, item.status);
    if (item.bio.startsWith("RACE-MARKER")) raceId = link.id;
  }

  // While the model is "thinking" about the race creator, a person approves them.
  beforeAnthropicAnswers = async (prompt) => {
    if (prompt.includes("RACE-MARKER")) {
      await db.campaignCreator.update({ where: { id: raceId }, data: { status: "approved" } });
    }
  };

  const progress = await scoreCampaign(campaign.id, user.id);
  beforeAnthropicAnswers = async () => {};
  assert.equal(progress.status, "completed");

  const after = await db.campaignCreator.findMany({
    where: { campaignId: campaign.id },
    include: { assessments: true },
  });
  const discoveredAtStart = [...initial.values()].filter((status) => status === "discovered").length;

  for (const creator of after) {
    const was = initial.get(creator.id)!;
    if (creator.id === raceId) {
      // The human decision wins; the job must not overwrite it or attach a score to it.
      assert.equal(creator.status, "approved");
      assert.equal(creator.assessments.length, 0);
      assert.equal(creator.fitScore, null);
    } else if (was === "discovered") {
      assert.equal(creator.status, "scored", "a discovered creator ends as scored, never further");
      assert.equal(creator.assessments.length, 1);
      assert.equal(creator.priorityReview, creator.assessments[0].score >= 75);
    } else {
      assert.equal(creator.status, was, `scoring must not touch a creator who was ${was}`);
      assert.equal(creator.assessments.length, 0);
      assert.equal(creator.priorityReview, false);
    }
  }

  // Scored everyone it should have, and nothing was approved by the job itself.
  assert.equal(after.filter((creator) => creator.assessments.length === 1).length, discoveredAtStart - 1);
  assert.equal(after.filter((creator) => creator.status === "approved").length, 2, "only the two approved by people");

  // Every status change the job logged is discovered -> scored.
  const changes = await db.activity.findMany({
    where: { kind: "status_change", campaignCreator: { campaignId: campaign.id } },
  });
  assert.equal(changes.length, discoveredAtStart - 1);
  for (const change of changes) assert.match(change.body, /^Status changed from Discovered to Scored by AI fit scoring/);

  // A second run finds nothing left to do and changes nothing.
  const again = await scoreCampaign(campaign.id, user.id);
  assert.equal(again.totals.scored, 0);
});

test("sign-in is locked after 5 failed attempts per email and IP in 15 minutes", async () => {
  const { clearFailedAttempts, isLockedOut, recordFailedAttempt, throttleKey, ATTEMPT_WINDOW_MS, MAX_FAILED_ATTEMPTS } =
    await import("@/lib/login-throttle");

  const now = new Date();
  const key = throttleKey("Someone@Example.com", "203.0.113.5");
  assert.equal(key, throttleKey("someone@example.com ", "203.0.113.5"), "email case and spaces do not matter");

  for (let attempt = 1; attempt < MAX_FAILED_ATTEMPTS; attempt++) await recordFailedAttempt(key, now);
  assert.equal(await isLockedOut(key, now), false, "four failures: still allowed");

  await recordFailedAttempt(key, now);
  assert.equal(await isLockedOut(key, now), true, "five failures: locked");

  assert.equal(await isLockedOut(throttleKey("someone@example.com", "198.51.100.7"), now), false, "another IP is separate");
  assert.equal(await isLockedOut(throttleKey("other@example.com", "203.0.113.5"), now), false, "another email is separate");

  const afterWindow = new Date(now.getTime() + ATTEMPT_WINDOW_MS + 1000);
  assert.equal(await isLockedOut(key, afterWindow), false, "unlocked once 15 minutes have passed");

  await clearFailedAttempts(key);
  assert.equal(await isLockedOut(key, now), false, "a successful sign-in clears the count");
});

test("a sign-in that could not be checked is never reported as a wrong password", async () => {
  const { COULD_NOT_CHECK, signInErrorMessage, wasRefused, WRONG_EMAIL_OR_PASSWORD } = await import("@/lib/sign-in-errors");

  // The email or password was looked at and refused.
  assert.equal(signInErrorMessage({ type: "CredentialsSignin", code: "credentials" }), WRONG_EMAIL_OR_PASSWORD);
  assert.match(WRONG_EMAIL_OR_PASSWORD, /^Email or password is incorrect\./);
  assert.match(signInErrorMessage({ type: "CredentialsSignin", code: "rate_limited" }), /Too many failed attempts/);
  assert.match(signInErrorMessage({ type: "CredentialsSignin", code: "temp_password_expired" }), /expired/);

  // The check never ran. A database that did not answer arrives as a CallbackRouteError.
  for (const type of ["CallbackRouteError", "AuthError", undefined]) {
    assert.equal(wasRefused({ type }), false);
    assert.equal(signInErrorMessage({ type }), COULD_NOT_CHECK);
  }
  assert.doesNotMatch(COULD_NOT_CHECK, /incorrect/i);
});

/* --------------------------------------------------------------------------
 * The automated creator journey: timers, product selection, delivery.
 * ------------------------------------------------------------------------ */

async function makeCreator(campaignId: string, handle: string, data: Record<string, unknown> = {}) {
  const influencer = await db.influencer.create({
    data: { name: `Person ${handle}`, profiles: { create: { platform: "instagram", handle } } },
  });
  return db.campaignCreator.create({ data: { campaignId, influencerId: influencer.id, ...data } });
}
/** A creator who said yes and holds a selection link that is good for 14 days. */
const makeCreatorWithLink = (campaignId: string, handle: string, token: string, data: Record<string, unknown> = {}) =>
  makeCreator(campaignId, handle, { status: "interested", selectionToken: token, selectionExpiresAt: new Date(Date.now() + 14 * DAY_MS), ...data });
const readCreator = (id: string) => db.campaignCreator.findUniqueOrThrow({ where: { id } });
/** A US shipping address; each test changes only what it needs to. */
const usAddress = (over: Record<string, string> = {}) => ({
  shipName: "Jane Example", address1: "1 Main St", address2: "", city: "Austin", state: "TX",
  postalCode: "78701", country: "United States", phone: "", note: "", ...over,
});

test("the daily run schedules follow-ups, closes silent creators and leaves everyone else alone", async () => {
  const { runAutomations } = await import("@/lib/automation");
  const { campaign } = await makeUserAndCampaign("timers", ["home decor"]);
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);

  // Campaign defaults: follow-up after 4 days, 2 follow-ups, close 7 days after the last one.
  const due = await makeCreator(campaign.id, "timers_due", { status: "contacted", lastContactedAt: ago(5) });
  const fresh = await makeCreator(campaign.id, "timers_fresh", { status: "contacted", lastContactedAt: ago(1) });
  const silent = await makeCreator(campaign.id, "timers_silent", { status: "contacted", lastContactedAt: ago(8), followUpsSent: 2 });
  const recentFinal = await makeCreator(campaign.id, "timers_final", { status: "contacted", lastContactedAt: ago(5), followUpsSent: 2 });
  const legacy = await makeCreator(campaign.id, "timers_legacy", { status: "contacted" });
  const replied = await makeCreator(campaign.id, "timers_replied", { status: "replied" });
  const done = await makeCreator(campaign.id, "timers_done", { status: "completed" });
  const blocked = await makeCreator(campaign.id, "timers_blocked", { status: "blacklisted" });

  const summary = await runAutomations("manual", now);
  assert.equal(summary.followUpsDue, 1);
  assert.equal(summary.closedNoReply, 1);

  const dueNow = await readCreator(due.id);
  assert.equal(dueNow.status, "follow_up_due");
  assert.equal(dueNow.nextAction, "Send follow-up 1");
  assert.equal(dueNow.waitingOn, "team");

  const freshNow = await readCreator(fresh.id);
  assert.equal(freshNow.status, "contacted", "one day of silence is not enough");
  assert.equal(freshNow.waitingOn, "creator");
  assert.equal(freshNow.nextActionDueAt?.getTime(), ago(1).getTime() + 4 * DAY_MS);

  assert.equal((await readCreator(silent.id)).status, "no_reply");
  assert.equal((await readCreator(silent.id)).nextAction, null, "a closed creator has no next action");
  assert.equal((await readCreator(recentFinal.id)).status, "contacted", "the final wait has not run out yet");

  // Imported creators have no "last contacted" date: the portal must not guess.
  assert.equal((await readCreator(legacy.id)).status, "contacted");

  assert.equal((await readCreator(replied.id)).nextAction, "Answer the creator");
  assert.equal((await readCreator(done.id)).nextAction, null);
  assert.equal((await readCreator(blocked.id)).status, "blacklisted");
  assert.equal((await readCreator(blocked.id)).nextAction, null);

  // Every automatic change is logged as automatic, under the Automation account.
  const logs = await db.activity.findMany({
    where: { campaignCreatorId: { in: [due.id, silent.id] } },
    include: { user: { select: { name: true, isSystem: true } } },
  });
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.equal(log.automated, true);
    assert.equal(log.user.isSystem, true);
    assert.match(log.body, /automatically/);
  }

  // Running it again changes nothing.
  const again = await runAutomations("manual", now);
  assert.deepEqual([again.followUpsDue, again.closedNoReply, again.nextActionsUpdated], [0, 0, 0]);
});

test("a creator can choose only what the campaign offers, and every gift waits for a person to approve it", async () => {
  const { recordSelection } = await import("@/lib/selection-flow");
  const { decideGiftItems } = await import("@/lib/gift-flow");
  const { user, campaign } = await makeUserAndCampaign("selection", ["home decor"]);
  const email = "creator@example.com";

  // Each has an Amazon link, so each one that is refused is refused for its own reason.
  const amazonUrl = "https://www.amazon.com/dp/B0TESTTEST";
  const inStock = await db.product.create({ data: { brandId: "test", sku: "T-IN", title: "Tablecloth", color: "Blue", stock: 12, amazonUrl } });
  const soldOut = await db.product.create({ data: { brandId: "test", sku: "T-OUT", title: "Tablecloth", color: "Red", stock: 0, amazonUrl } });
  const otherBrand = await db.product.create({ data: { brandId: "another", sku: "O-1", title: "Napkin", stock: 5, amazonUrl } });
  const notGiftable = await db.product.create({ data: { brandId: "test", sku: "T-NO", title: "Quilt", stock: 5, giftable: false, amazonUrl } });
  const notLive = await db.product.create({ data: { brandId: "test", sku: "T-GONE", title: "Runner", stock: 5, archived: true, amazonUrl } });
  const nothingToShow = await db.product.create({ data: { brandId: "test", sku: "T-BLIND", title: "Runner", stock: 5 } });

  const address = usAddress({ country: "usa", phone: "512-555-0100" });
  const withToken = (handle: string, token: string, data: Record<string, unknown> = {}) => makeCreatorWithLink(campaign.id, handle, token, data);

  const us = await withToken("sel_us", "token-us");

  // Unknown token, sold out, another brand's product, a product that is switched off, one that is
  // no longer live on Amazon and one with no link or photo to look at are all refused.
  assert.equal((await recordSelection("no-such-token", inStock.id, address, email)).ok, false);
  for (const product of [soldOut, otherBrand, notGiftable, notLive, nothingToShow]) {
    const refused = await recordSelection("token-us", product.id, address, email);
    assert.equal(refused.ok, false, `${product.sku} must not be selectable`);
  }
  assert.equal(await db.giftOrder.count(), 0);

  // A US address with an in-stock product is recorded, but nothing is approved without a person (no automatic rules).
  const ok = await recordSelection("token-us", inStock.id, address, email);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.approved, false);
  const order = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: us.id }, include: { lines: true } });
  assert.equal(order.status, "needs_approval");
  assert.equal(order.country, "United States");
  assert.deepEqual([order.approvalNote, order.approvedById, order.approvedAt], [null, null, null]);
  assert.equal(order.contactEmail, email);
  const usNow = await readCreator(us.id);
  assert.equal(usNow.status, "address_collected");
  assert.equal(usNow.nextAction, "Approve the gift order");
  assert.equal(usNow.selectionToken, null, "the link is spent once a choice is in");
  assert.ok(usNow.selectionUsedAt);
  assert.ok(order.address1.startsWith("enc:v1:"), "the address is stored encrypted");
  assert.ok(order.shipName.startsWith("enc:v1:"));
  const waitingNote = await db.activity.findFirst({ where: { campaignCreatorId: us.id, kind: "note" }, orderBy: { createdAt: "desc" } });
  assert.equal(waitingNote?.body, "Gift order waiting for a person to approve its item in Gifts.");

  // A person approves it item by item; then it is approved in their name and the Amazon order is next.
  assert.deepEqual(await decideGiftItems(order.id, { [order.lines[0].id]: true }, user.id), { ok: true, approved: 1, rejected: 0 });
  const approvedOrder = await db.giftOrder.findUniqueOrThrow({ where: { id: order.id }, include: { approvedBy: true } });
  assert.equal(approvedOrder.status, "approved");
  assert.equal(approvedOrder.approvedById, user.id);
  assert.equal(approvedOrder.approvedBy?.isSystem, false, "approved by a person, never the Automation account");
  assert.equal((await readCreator(us.id)).nextAction, "Place the Amazon order");

  // The link works once.
  assert.equal((await recordSelection("token-us", inStock.id, address, email)).ok, false);

  // Outside the US: recorded, and waits for a person like every other gift.
  const abroad = await withToken("sel_abroad", "token-abroad");
  const foreign = await recordSelection("token-abroad", inStock.id, { ...address, country: "Canada" }, "abroad@example.com");
  assert.equal(foreign.ok && foreign.approved, false);
  const foreignOrder = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: abroad.id } });
  assert.equal(foreignOrder.status, "needs_approval");
  assert.equal(foreignOrder.approvalNote, null, "no rule reasons any more");
  assert.equal((await readCreator(abroad.id)).nextAction, "Approve the gift order");

  // A paid collaboration with no approved fee also waits for a person.
  const paid = await withToken("sel_paid", "token-paid", { collaborationType: "paid", requestedFee: 300 });
  const paidResult = await recordSelection("token-paid", inStock.id, address, "paid@example.com");
  assert.equal(paidResult.ok && paidResult.approved, false);
  const paidOrder = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: paid.id } });
  assert.deepEqual([paidOrder.status, paidOrder.approvalNote], ["needs_approval", null]);

  // A blacklisted creator's link is dead.
  await withToken("sel_blocked", "token-blocked", { status: "blacklisted" });
  assert.equal((await recordSelection("token-blocked", inStock.id, address, email)).ok, false);
});

test("the content clock starts at delivery, and tracking moves the creator forward only", async () => {
  const { recordSelection } = await import("@/lib/selection-flow");
  const { applyTracking, decideGiftItems } = await import("@/lib/gift-flow");
  const { runAutomations } = await import("@/lib/automation");
  const { user, campaign } = await makeUserAndCampaign("delivery", ["home decor"]);

  const product = await db.product.create({
    data: { brandId: "test", sku: "D-1", title: "Runner", stock: 3, amazonUrl: "https://www.amazon.com/dp/B0TESTTEST" },
  });
  const creator = await makeCreatorWithLink(campaign.id, "delivery_one", "token-delivery");
  await recordSelection("token-delivery", product.id, usAddress({ shipName: "Sam Example", address1: "2 Oak Ave", city: "Reno", state: "NV", postalCode: "89501" }), "sam@example.com");
  const gift = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, include: { lines: true } });
  // Every gift waits for a person now: approve its one item before it can be ordered.
  assert.equal((await decideGiftItems(gift.id, { [gift.lines[0].id]: true }, user.id)).ok, true);
  const read = () => readCreator(creator.id);

  await applyTracking(gift.id, { orderNumber: "S01-1111111-2222222" }, user.id);
  assert.equal((await db.giftOrder.findUniqueOrThrow({ where: { id: gift.id } })).status, "ordered");
  assert.equal((await read()).status, "address_collected");
  assert.equal((await read()).nextAction, "Add the tracking number");

  await applyTracking(gift.id, { carrier: "UPS", trackingNumber: "1Z999" }, user.id);
  assert.equal((await read()).status, "product_shipped");
  assert.equal((await read()).contentDueAt, null, "shipping alone must not start the content clock");

  const delivered = new Date(Date.now() - 3 * DAY_MS);
  await applyTracking(gift.id, { delivered }, user.id);
  const afterDelivery = await read();
  assert.equal(afterDelivery.status, "content_expected");
  assert.equal(afterDelivery.contentDueAt?.getTime(), delivered.getTime() + 21 * DAY_MS, "due 21 days after delivery");
  // Delivered three days ago and nothing sent since: the arrival check (day 3) is the touch that is due.
  assert.equal(afterDelivery.nextAction, "Ask whether everything arrived");
  assert.equal(afterDelivery.nextActionDueAt?.getTime(), delivered.getTime() + 3 * DAY_MS, "arrival check 3 days after delivery");

  // Eight days after delivery the reminder is due; on the due day the posting-date check is.
  await runAutomations("manual", new Date(delivered.getTime() + 8 * DAY_MS));
  assert.equal((await read()).nextAction, "Send a content reminder");
  await runAutomations("manual", new Date(delivered.getTime() + 22 * DAY_MS));
  assert.equal((await read()).nextAction, "Check the agreed posting date");

  // A late tracking update must not drag back a creator who has already posted.
  await db.campaignCreator.update({ where: { id: creator.id }, data: { status: "content_posted" } });
  await applyTracking(gift.id, { trackingNumber: "1Z000" }, user.id);
  assert.equal((await read()).status, "content_posted");
});

/* --------------------------------------------------------------------------
 * The product list: Amazon's listing report, stock files, what creators see.
 * ------------------------------------------------------------------------ */

/**
 * A small Category Listing Report laid out like Amazon's: notes on top, a row
 * of column titles, a row of field names, one made-up example, then the
 * listings. The columns are in an order of their own, with look-alikes mixed
 * in, because the real report's order differs from account to account.
 */
function listingSheet(rows: Record<string, string>[]): unknown[][] {
  const columns: [key: string, title: string, field: string][] = [
    ["status", "Status", "::listing_status"],
    ["type", "Product Type", "product_type#1.value"],
    ["sku", "SKU", "contribution_sku#1.value"],
    ["title", "Title", "::title"],
    ["parentage", "Parentage Level", "parentage_level[marketplace_id=ATVPDKIKX0DER]#1.value"],
    ["brand", "Brand Name", "brand[marketplace_id=ATVPDKIKX0DER][language_tag=en_US]#1.value"],
    ["idType", "Product Id Type", "amzn1.volt.ca.product_id_type"],
    ["id", "Product Id", "amzn1.volt.ca.product_id_value"],
    ["image", "Main Image URL", "main_product_image_locator[marketplace_id=ATVPDKIKX0DER]#1.media_location"],
    // Amazon's other photos; the columns are read in their number order, wherever they sit.
    ["other3", "Other Image URL 3", "other_product_image_locator_3[marketplace_id=ATVPDKIKX0DER]#1.media_location"],
    ["other1", "Other Image URL 1", "other_product_image_locator_1[marketplace_id=ATVPDKIKX0DER]#1.media_location"],
    ["other2", "Other Image URL 2", "other_product_image_locator_2[marketplace_id=ATVPDKIKX0DER]#1.media_location"],
    ["swatch", "Swatch Image URL", "swatch_product_image_locator[marketplace_id=ATVPDKIKX0DER]#1.media_location"],
    ["colorMap", "Color Map", "color[marketplace_id=ATVPDKIKX0DER][language_tag=en_US]#1.standardized_values#1"],
    ["color", "Color", "color[marketplace_id=ATVPDKIKX0DER][language_tag=en_US]#1.value"],
    ["size", "Size", "size[marketplace_id=ATVPDKIKX0DER][language_tag=en_US]#1.value"],
    ["apparelSize", "Apparel Size Value", "apparel_size[marketplace_id=ATVPDKIKX0DER]#1.size"],
    ["condition", "Item Condition", "condition_type[marketplace_id=ATVPDKIKX0DER]#1.value"],
    ["channel", "Fulfillment Channel Code (US)", "fulfillment_availability#1.fulfillment_channel_code"],
    ["b2bPrice", "Your Price USD (B2B)", "purchasable_offer[marketplace_id=ATVPDKIKX0DER][audience=B2B]#1.our_price#1.schedule#1.value_with_tax"],
    ["price", "Your Price USD", "purchasable_offer[marketplace_id=ATVPDKIKX0DER][audience=ALL]#1.our_price#1.schedule#1.value_with_tax"],
  ];
  const line = (row: Record<string, string>) => columns.map(([key]) => row[key] ?? "");
  return [
    ["settings=feedType=256"],
    ["Use ENGLISH to fill this template."],
    ["Reference Group", "", "Listing Identity"],
    columns.map(([, title]) => title),
    columns.map(([, , field]) => field),
    line({ status: "Active", type: "ACCESSORY", sku: "ABC123", title: "Amazon Essentials Example", id: "B000000000", idType: "ASIN" }),
    ...rows.map(line),
  ];
}

test("Amazon's listing report: only what can be shipped becomes a product, and nothing a person decided is undone", async () => {
  const { readListingRows } = await import("@/lib/amazon-listing");
  const { importAmazonListings, importProducts } = await import("@/lib/products");
  const { offerStatus } = await import("@/lib/product-list");
  const { recordSelection } = await import("@/lib/selection-flow");
  const { user } = await makeUserAndCampaign("catalogue", ["home decor"]);
  const source = { userId: user.id, fileName: "test-report.xlsx" };
  const BRAND = "cotton-print-club";

  const photo = (id: string) => `https://m.media-amazon.com/images/I/${id}.jpg`;
  // A listing that is on sale, new and shipped by Amazon, unless a row says otherwise.
  const listing = (over: Record<string, string>) => ({
    status: "Active", type: "TABLECLOTH", parentage: "Child", brand: "CPC COTTON PRINT CLUB", idType: "ASIN",
    condition: "New", channel: "Fulfillment by Amazon (NA)", price: "39.99", b2bPrice: "1.00", colorMap: "Green", ...over,
  });
  const sheet = listingSheet([
    listing({ sku: "FAMILY", title: "CPC Tablecloth", parentage: "Parent", idType: "", price: "" }),
    listing({ sku: "CPC-T1", title: "CPC Sage Green Round Tablecloth 60 Inch", id: "B0AAAAAAA1", image: photo("t1"), other1: photo("t1b"), other2: photo("t1c"), other3: photo("t1"), swatch: photo("t1swatch"), color: "Sage Green", size: '60" (Round)' }),
    listing({ sku: "CPC-T2", title: "CPC Sage Green Tablecloth 90 x 60", id: "B0AAAAAAA2", image: photo("t2"), color: "sage green", size: '90" x 60"', channel: "AMAZON_US2MX_RAFN" }),
    listing({ sku: "CPC-T3", title: "CPC Indigo Tablecloth", id: "B0AAAAAAA3", status: "Inactive", color: "Indigo Blue" }),
    { status: "T", type: "APRON", sku: "CPC-BUNDLE", title: "CPC Kitchen Bundle", brand: "CPC COTTON PRINT CLUB" },
    listing({ sku: "amzn.gr.CPC-T1-abc-LN", title: "CPC Sage Green Round Tablecloth 60 Inch", id: "B0AAAAAAA1", condition: "Used - Like New" }),
    listing({ sku: "CPC-FBM", title: "CPC Tablecloth sent from our own shelf", id: "B0AAAAAAA7", channel: "Fulfillment by Merchant (Default)" }),
    listing({ sku: "Amazon.Found.B0AAAAAAA1", title: "CPC Sage Green Round Tablecloth 60 Inch", id: "B0AAAAAAA1", color: "Sage Green", size: '60" (Round)' }),
    listing({ sku: "PLR-1", type: "RUG", title: "PREPPYLOOM RUGS Jute Rug", brand: "PREPPYLOOM RUGS", id: "B0AAAAAAA9", image: photo("rug"), color: "Natural", size: "2x3" }),
    listing({ sku: "CPC-NEW", type: "BLANKET", title: "CPC Reversible Cotton King Quilt", idType: "GTIN Exempt", color: "Agate Green", size: "King" }),
    listing({ sku: "CPC-DRESS", type: "DRESS", title: "CPC Block Print Dress", id: "B0AAAAAAB1", image: photo("dress"), color: "Pink", apparelSize: "Large" }),
    listing({ sku: "CPC-OLD-OFF", title: "CPC Poppy Pink Tablecloth", id: "B0AAAAAAB2", image: photo("off"), color: "Poppy Pink", size: "60 in" }),
    listing({ sku: "CPC-BACK", title: "CPC Sage Green Tablecloth 60 Inch", id: "B0AAAAAAB3", image: photo("back"), size: "60 in" }),
    listing({ sku: "RIDHI-1", title: "CPC listing whose SKU the other brand already has", id: "B0AAAAAAB4", color: "Red", size: "60 in" }),
  ]);

  const read = readListingRows(sheet);
  assert.ok("listings" in read, "the report is recognised by its field names, wherever the columns sit");
  const { listings } = read;
  assert.equal(listings.length, 14, "every listing is read, and Amazon's example row is not one of them");
  assert.equal(listings.some((row) => row.sku === "ABC123"), false);
  assert.deepEqual(readListingRows([["sku", "title"], ["X-1", "Just a spreadsheet"]]), {
    error:
      "This does not look like Amazon's Category Listing Report. Download it from Seller Central (Inventory, Inventory Reports) and upload the file unchanged.",
  });

  // What the team already has: one switched off, one hidden earlier, one Amazon no longer lists, one of the other brand's.
  await db.product.createMany({
    data: [
      { brandId: BRAND, sku: "CPC-OLD-OFF", title: "Old name", asin: "B0OLDOLD01", websiteUrl: "https://example.com/poppy", stock: 7, giftable: false },
      { brandId: BRAND, sku: "CPC-BACK", title: "Tablecloth", color: "SAGE GREEN", archived: true },
      { brandId: BRAND, sku: "CPC-GONE", title: "Tablecloth", amazonUrl: "https://www.amazon.com/dp/B0GONEGONE" },
      { brandId: BRAND, sku: "CPC-T3", title: "Tablecloth", amazonUrl: "https://www.amazon.com/dp/B0AAAAAAA3" },
      { brandId: "ridhi", sku: "RIDHI-1", title: "Ridhi Runner" },
    ],
  });
  const product = (sku: string) => db.product.findUniqueOrThrow({ where: { sku } });

  // The other brand's report is refused outright: it would hide this brand's whole list.
  const wrongBrand = await importAmazonListings(listings, "ridhi", source);
  assert.match(wrongBrand?.error ?? "", /looks like the Cotton Print Club report/);
  assert.equal(await db.product.count({ where: { brandId: BRAND } }), 4, "a refused report changes nothing");
  assert.equal((await product("CPC-GONE")).archived, false);

  const report = await importAmazonListings(listings, BRAND, source);
  assert.equal(report?.error, undefined);
  assert.deepEqual([report?.added, report?.updated, report?.hidden], [5, 2, 2]);

  // Group headings, bundles, used returns, merchant-shipped listings and Amazon's own duplicate never become products.
  for (const sku of ["FAMILY", "CPC-BUNDLE", "amzn.gr.CPC-T1-abc-LN", "CPC-FBM", "Amazon.Found.B0AAAAAAA1", "ABC123"]) {
    assert.equal(await db.product.count({ where: { sku } }), 0, `${sku} must not become a product`);
  }

  const t1 = await product("CPC-T1");
  assert.equal(t1.title, "Tablecloth");
  assert.equal(t1.listingName, "CPC Sage Green Round Tablecloth 60 Inch");
  assert.equal(t1.amazonUrl, "https://www.amazon.com/dp/B0AAAAAAA1");
  assert.equal(t1.imageUrl, photo("t1"));
  // Amazon's other photos are kept in their order, for the creator's full-screen view: not the main one again, not the swatch.
  assert.deepEqual(listings.find((row) => row.sku === "CPC-T1")?.otherImages, [photo("t1b"), photo("t1c")]);
  assert.deepEqual(t1.imageUrls, [photo("t1b"), photo("t1c")]);
  assert.deepEqual((await product("CPC-T2")).imageUrls, [], "a listing with one photo has no others");
  assert.equal(t1.price?.toFixed(2), "39.99", "the shop price, not the business price");
  assert.equal(offerStatus(t1), "offered");
  assert.equal((await product("CPC-T2")).color, "Sage Green", "one spelling per colour");
  assert.equal((await product("CPC-DRESS")).size, "Large", "clothing sizes are read from their own column");
  assert.equal((await product("CPC-NEW")).title, "Reversible Quilt", "named as the website menu names it");

  // Another label sold from the same account is listed but switched off.
  const rug = await product("PLR-1");
  assert.equal(rug.giftable, false);
  assert.equal(offerStatus(rug), "not_offered");

  // A product someone switched off stays off, and what the report does not cover is kept.
  const off = await product("CPC-OLD-OFF");
  assert.deepEqual(
    [off.giftable, off.title, off.asin, off.websiteUrl, off.stock],
    [false, "Tablecloth", "B0AAAAAAB2", "https://example.com/poppy", 7],
  );
  const back = await product("CPC-BACK");
  assert.equal(back.archived, false, "a product that is live again comes back");
  assert.equal(back.color, "Sage Green", "a colour kept from before is spelt like the rest");

  // Gone from Amazon, or no longer on sale: hidden, never deleted.
  assert.equal((await product("CPC-GONE")).archived, true);
  assert.equal((await product("CPC-T3")).archived, true);
  assert.deepEqual([(await product("RIDHI-1")).brandId, (await product("RIDHI-1")).title], ["ridhi", "Ridhi Runner"], "the other brand's product is left alone");

  const logged = await db.activity.findMany({ where: { userId: user.id, kind: "csv_import" } });
  assert.equal(logged.length, 1);
  assert.match(logged[0].body, /Cotton Print Club updated from Amazon report "test-report.xlsx"/);

  // The same report again changes nothing.
  const again = await importAmazonListings(listings, BRAND, source);
  assert.deepEqual([again?.added, again?.updated, again?.hidden], [0, 0, 0]);

  // A report that is only a small part of the catalogue hides nothing.
  const part = await importAmazonListings(listings.filter((row) => row.sku === "CPC-T1"), BRAND, source);
  assert.deepEqual([part?.added, part?.updated, part?.hidden], [0, 0, 0]);
  // A report read before photos were kept (no other photos in it) leaves the stored ones alone.
  await importAmazonListings(listings.filter((row) => row.sku === "CPC-T1").map((row) => ({ ...row, otherImages: [] })), BRAND, source);
  assert.deepEqual((await product("CPC-T1")).imageUrls, [photo("t1b"), photo("t1c")]);
  assert.equal((await product("CPC-T2")).archived, false);

  // A creator can pick what is offered and nothing else.
  const campaign = await db.campaign.create({
    data: { name: "catalogue gifts", brandId: BRAND, brief: "Gift table linens.", nicheKeywords: ["home decor"], negativeKeywords: [] },
  });
  await makeCreatorWithLink(campaign.id, "catalogue_one", "token-catalogue");
  const address = usAddress({ shipName: "Ana Example", address1: "3 Elm St", city: "Boise", state: "ID", postalCode: "83702" });
  for (const sku of ["PLR-1", "CPC-NEW", "CPC-GONE", "CPC-OLD-OFF"]) {
    const refused = await recordSelection("token-catalogue", (await product(sku)).id, address, "ana@example.com");
    assert.equal(refused.ok, false, `${sku} must not be selectable`);
  }
  assert.equal((await recordSelection("token-catalogue", t1.id, address, "ana@example.com")).ok, true);

  // An Amazon inventory file refreshes stock and price, keeps what it does not mention, and adds nothing unknown.
  const stockFile = [
    "sku\tasin\tproduct-name\tyour-price\tafn-fulfillable-quantity",
    "CPC-T1\tB0AAAAAAA1\tCPC Sage Green Round Tablecloth 60 Inch\t41.50\t12",
    "CPC-T2\t\t\t\t0",
    "NOT-LISTED\tB0ZZZZZZZ1\tSomething else\t9.99\t3",
  ].join("\n");
  const stock = await importProducts(stockFile, BRAND, { userId: user.id, fileName: "inventory.txt" });
  assert.deepEqual([stock?.added, stock?.updated, stock?.skipped], [0, 2, 1]);
  const t1Stocked = await product("CPC-T1");
  assert.deepEqual([t1Stocked.stock, t1Stocked.price?.toFixed(2)], [12, "41.50"]);
  const t2SoldOut = await product("CPC-T2");
  assert.deepEqual([t2SoldOut.stock, t2SoldOut.asin, t2SoldOut.listingName], [0, "B0AAAAAAA2", "CPC Sage Green Tablecloth 90 x 60"]);
  assert.equal(offerStatus(t2SoldOut), "sold_out");
  assert.equal(await db.product.count({ where: { sku: "NOT-LISTED" } }), 0);

  // A link that is not a web address is never stored: it would be shown to creators as something to click.
  const badLink = await importProducts('sku,website_url,image_url\nCPC-T1,javascript:alert(1),"data:text/html,x"', BRAND, { userId: user.id, fileName: "links.csv" });
  assert.equal(badLink?.updated, 0);
  assert.deepEqual([(await product("CPC-T1")).websiteUrl, (await product("CPC-T1")).imageUrl], [null, photo("t1")]);
});

test("the reason a product is or is not offered is the same on screen and in the database", async () => {
  const { OFFER_STATUSES, OFFER_STATUS_WHERE, offerStatus } = await import("@/lib/product-list");
  const BRAND = "status-check";

  // Every combination of: live or not, switched on or off, stock unknown / none / some, and what there is to look at.
  const looks = [{}, { imageUrl: "https://example.com/a.jpg" }, { amazonUrl: "https://www.amazon.com/dp/B0TESTTEST" }, { websiteUrl: "https://example.com/a" }];
  const data = [];
  for (const archived of [false, true]) {
    for (const giftable of [true, false]) {
      for (const stock of [null, 0, 5]) {
        for (const look of looks) data.push({ brandId: BRAND, sku: `S-${data.length}`, title: "Tablecloth", archived, giftable, stock, ...look });
      }
    }
  }
  await db.product.createMany({ data });
  const all = await db.product.findMany({ where: { brandId: BRAND } });
  assert.equal(all.length, 48);

  let counted = 0;
  for (const status of OFFER_STATUSES) {
    const found = await db.product.findMany({ where: { AND: [{ brandId: BRAND }, OFFER_STATUS_WHERE[status]] }, select: { sku: true } });
    const expected = all.filter((product) => offerStatus(product) === status).map((product) => product.sku);
    assert.deepEqual(found.map((product) => product.sku).sort(), expected.sort(), `"${status}" must mean the same in both places`);
    counted += found.length;
  }
  assert.equal(counted, all.length, "every product has exactly one status");
  // 2 of the 3 stock states, 3 of the 4 "looks", live and switched on.
  assert.equal(all.filter((product) => offerStatus(product) === "offered").length, 6);
});

/* --------------------------------------------------------------------------
 * Two brands, and people who work on one of them.
 * ------------------------------------------------------------------------ */

test("someone who works on one brand can find only that brand's campaigns, creators, gift orders and activity", async () => {
  const { activityIn, activityOfInfluencer, allowed, viewed } = await import("@/lib/brand-scope");
  const { findPossibleDuplicates } = await import("@/lib/review-queue");
  const A = "scope-a";
  const B = "scope-b";

  const person = (name: string) => db.user.create({ data: { name, email: `${name}@scope.example`, passwordHash: "x" } });
  const [anna, bela] = await Promise.all([person("anna"), person("bela")]);
  // What the session hands to the pages and actions for each kind of person.
  const onA = { id: anna.id, brandId: A, viewBrand: A };
  const onB = { id: bela.id, brandId: B, viewBrand: B };
  const both = { id: anna.id, brandId: null, viewBrand: null };

  const campaign = (name: string, brandId: string) =>
    db.campaign.create({ data: { name, brandId, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } });
  const [campaignA, campaignB] = await Promise.all([campaign("scope campaign A", A), campaign("scope campaign B", B)]);

  // One creator each, one who works with both brands, and one in no campaign at all.
  const onlyA = await makeCreator(campaignA.id, "scope_only_a");
  const onlyB = await makeCreator(campaignB.id, "scope_only_b");
  const sharedInA = await makeCreator(campaignA.id, "scope_shared");
  const sharedInB = await db.campaignCreator.create({ data: { campaignId: campaignB.id, influencerId: sharedInA.influencerId } });
  const nobody = await db.influencer.create({ data: { name: "In no campaign", profiles: { create: { platform: "instagram", handle: "scope_nobody" } } } });

  const product = (sku: string, brandId: string) => db.product.create({ data: { brandId, sku, title: "Tablecloth" } });
  const [productA, productB] = await Promise.all([product("SCOPE-A", A), product("SCOPE-B", B)]);
  const gift = (campaignCreatorId: string, productId: string) =>
    db.giftOrder.create({
      data: {
        campaignCreatorId, productId, status: "approved", shipName: "Test Person", address1: "1 Main St",
        city: "Austin", state: "TX", postalCode: "78701", country: "United States",
      },
    });
  const [giftA, giftB] = await Promise.all([gift(onlyA.id, productA.id), gift(onlyB.id, productB.id)]);

  const note = (body: string, userId: string, ids: { campaignCreatorId?: string; influencerId?: string } = {}) =>
    db.activity.create({ data: { userId, kind: "note", body, ...ids } });
  await note("in campaign A", anna.id, { campaignCreatorId: onlyA.id, influencerId: onlyA.influencerId });
  await note("in campaign B", bela.id, { campaignCreatorId: onlyB.id, influencerId: onlyB.influencerId });
  await note("shared creator in A", anna.id, { campaignCreatorId: sharedInA.id, influencerId: sharedInA.influencerId });
  await note("shared creator in B", bela.id, { campaignCreatorId: sharedInB.id, influencerId: sharedInB.influencerId });
  await note("shared creator edited", bela.id, { influencerId: sharedInA.influencerId });
  await note("anna imported a file", anna.id);
  await note("bela imported a file", bela.id);

  const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
  const bodies = async (where: object) => (await db.activity.findMany({ where, select: { body: true } })).map((row) => row.body).sort();
  const mine = { id: { in: [onlyA.influencerId, onlyB.influencerId, sharedInA.influencerId, nobody.id] } };

  // Lists: each brand gets its own, and a creator who works with both appears in both.
  for (const [viewer, own, ownCreators, ownPeople, ownGift, ownProduct] of [
    [onA, campaignA, [onlyA, sharedInA], [onlyA.influencerId, sharedInA.influencerId], giftA, productA],
    [onB, campaignB, [onlyB, sharedInB], [onlyB.influencerId, sharedInA.influencerId], giftB, productB],
  ] as const) {
    const scope = viewed(viewer);
    assert.deepEqual(ids(await db.campaign.findMany({ where: scope.campaigns })), [own.id]);
    assert.deepEqual(ids(await db.campaignCreator.findMany({ where: scope.creators })), ids([...ownCreators]));
    assert.deepEqual(ids(await db.influencer.findMany({ where: scope.influencers })), [...ownPeople].sort());
    assert.deepEqual(ids(await db.giftOrder.findMany({ where: scope.gifts })), [ownGift.id]);
    assert.deepEqual(ids(await db.product.findMany({ where: scope.products })), [ownProduct.id]);
  }
  // Someone with both brands sees all four people, including the one in no campaign.
  assert.equal(await db.influencer.count({ where: { ...viewed(both).influencers, ...mine } }), 4);

  // Opening one record the way every page and action does: the other brand's is simply not there.
  const scopeA = allowed(onA);
  assert.equal(await db.campaign.findFirst({ where: { id: campaignB.id, ...scopeA.campaigns } }), null);
  assert.equal(await db.campaignCreator.findFirst({ where: { id: onlyB.id, ...scopeA.creators } }), null);
  assert.equal(await db.campaignCreator.findFirst({ where: { id: sharedInB.id, ...scopeA.creators } }), null, "the other brand's work with a shared creator");
  assert.equal(await db.influencer.findFirst({ where: { id: onlyB.influencerId, ...scopeA.influencers } }), null);
  assert.equal(await db.influencer.findFirst({ where: { id: nobody.id, ...scopeA.influencers } }), null, "a creator in no campaign belongs to no brand");
  assert.equal(await db.giftOrder.findFirst({ where: { id: giftB.id, ...scopeA.gifts } }), null);
  assert.equal(scopeA.includes(B), false);
  assert.ok(await db.campaignCreator.findFirst({ where: { id: onlyA.id, ...scopeA.creators } }));
  assert.ok(await db.influencer.findFirst({ where: { id: sharedInA.influencerId, ...scopeA.influencers } }));
  assert.ok(await db.giftOrder.findFirst({ where: { id: giftA.id, ...scopeA.gifts } }));

  // The sidebar choice narrows what someone with both brands looks at. It never widens anyone's view,
  // and it never changes what a person is allowed to open.
  assert.equal(viewed({ ...both, viewBrand: B }).brandId, B);
  assert.equal(allowed({ ...both, viewBrand: B }).brandId, null);
  assert.equal(viewed({ ...onA, viewBrand: B }).brandId, A);
  assert.equal(viewed({ ...onA, viewBrand: null }).brandId, A);

  // A brand nobody has heard of matches nothing rather than everything.
  const unknown = allowed({ id: anna.id, brandId: "no-such-brand", viewBrand: null });
  assert.equal(await db.campaign.count({ where: unknown.campaigns }), 0);
  assert.equal(await db.influencer.count({ where: unknown.influencers }), 0);
  assert.equal(await db.giftOrder.count({ where: unknown.gifts }), 0);

  // Activity: the brand's own campaigns, changes to a creator they work with, and their own imports.
  assert.deepEqual(await bodies(activityIn(viewed(onA), anna.id)), ["anna imported a file", "in campaign A", "shared creator edited", "shared creator in A"]);
  assert.deepEqual(await bodies(activityIn(viewed(onB), bela.id)), ["bela imported a file", "in campaign B", "shared creator edited", "shared creator in B"]);
  // On the shared creator's own page each brand sees its own journey and the changes to the person.
  assert.deepEqual(await bodies(activityOfInfluencer(viewed(onA), sharedInA.influencerId)), ["shared creator edited", "shared creator in A"]);
  assert.deepEqual(await bodies(activityOfInfluencer(viewed(both), sharedInA.influencerId)), ["shared creator edited", "shared creator in A", "shared creator in B"]);

  // "Possible duplicate" warnings never name a creator from the other brand.
  await db.socialProfile.create({ data: { influencerId: onlyB.influencerId, platform: "tiktok", handle: "scope.only.a" } });
  const item = {
    campaignCreatorId: onlyA.id, influencerId: onlyA.influencerId, name: "Person scope_only_a", email: null, location: null,
    status: "discovered" as const, priorityReview: false, score: null, lowFit: false, usSignal: null, emailStatus: "not_found" as const,
    reasons: [], latestPostUrl: null, latestPostAt: null,
    profiles: [{ id: "p", platform: "instagram" as const, handle: "scope_only_a", followers: null, bio: null, source: "manual" as const, fetchNote: null }],
  };
  assert.equal((await findPossibleDuplicates([item], scopeA.influencers)).size, 0);
  assert.equal((await findPossibleDuplicates([item], allowed(both).influencers)).get(onlyA.id)?.[0].influencerId, onlyB.influencerId);
});

test("the creator import fills blanks, never overwrites, keeps a note it cannot place, and stays inside the brand", async () => {
  const { importCreators, IMPORTED_NOTE } = await import("@/lib/creator-import");
  const { allowed } = await import("@/lib/brand-scope");
  const { user } = await makeUserAndCampaign("creator-import", ["home decor"]);
  const campaign = (name: string, brandId: string) =>
    db.campaign.create({ data: { name, brandId, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } });
  const [mine, theirs] = await Promise.all([campaign("Import campaign A", "import-a"), campaign("Import campaign B", "import-b")]);
  const onA = { id: user.id, brandId: "import-a", viewBrand: "import-a" };

  // A person the other brand already knows, with their own note and email.
  const known = await db.influencer.create({
    data: { name: "Known Person", email: "known@creator.example", notes: "Their note.", profiles: { create: { platform: "instagram", handle: "import_known" } } },
  });
  const csv = [
    "handle,platform,name,email,followers,campaign,status,notes,owner_email",
    `@import_new,instagram,New Person,new@creator.example,12.5k,,contacted,Said hello,${user.email}`,
    "https://www.instagram.com/import_known/,instagram,Someone Else,other@creator.example,900,Import campaign B,completed,Our note about them,",
    "import_new,instagram,,,,,,,",
  ].join("\n");

  // Someone tied to one brand must say which campaign the rows go into.
  const noCampaign = await importCreators(csv, { userId: user.id, scope: allowed(onA), fallbackCampaignId: "", fileName: "a.csv" });
  assert.equal(noCampaign.ok, false);

  // A check run reports everything and writes nothing.
  const check = await importCreators(csv, { userId: user.id, scope: allowed(onA), fallbackCampaignId: mine.id, fileName: "a.csv", checkOnly: true });
  assert.ok(check.ok);
  assert.deepEqual([check.added, check.updated, check.skipped], [1, 1, 1]);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: mine.id } }), 0);

  const report = await importCreators(csv, { userId: user.id, scope: allowed(onA), fallbackCampaignId: mine.id, fileName: "a.csv" });
  assert.ok(report.ok);
  assert.deepEqual([report.added, report.updated, report.skipped], [1, 1, 1]);

  const fresh = await db.influencer.findFirstOrThrow({ where: { profiles: { some: { handle: "import_new" } } }, include: { campaigns: true } });
  assert.deepEqual([fresh.name, fresh.email, fresh.notes], ["New Person", "new@creator.example", "Said hello"]);
  assert.deepEqual([fresh.campaigns[0].campaignId, fresh.campaigns[0].status, fresh.campaigns[0].ownerId], [mine.id, "contacted", user.id]);

  // The other brand's campaign cannot be named: the row lands in the chosen one. Nothing about the
  // person is overwritten, and the note that could not be placed is kept in the activity.
  const kept = await db.influencer.findUniqueOrThrow({ where: { id: known.id }, include: { campaigns: true } });
  assert.deepEqual([kept.name, kept.email, kept.notes], ["Known Person", "known@creator.example", "Their note."]);
  assert.deepEqual(kept.campaigns.map((link) => [link.campaignId, link.status]), [[mine.id, "completed"]]);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: theirs.id } }), 0);
  const note = await db.activity.findMany({ where: { influencerId: known.id, kind: "note" } });
  assert.deepEqual(note.map((entry) => [entry.body, entry.campaignCreatorId]), [[`${IMPORTED_NOTE}Our note about them`, kept.campaigns[0].id]]);
  const knownRow = report.details.find((detail) => detail.handle === "import_known");
  assert.match(knownRow?.notes.join(" ") ?? "", /"Import campaign B" not found; added to "Import campaign A" instead/);

  // The same file again changes nothing and repeats no note.
  const again = await importCreators(csv, { userId: user.id, scope: allowed(onA), fallbackCampaignId: mine.id, fileName: "a.csv" });
  assert.ok(again.ok);
  assert.deepEqual([again.added, again.updated, again.skipped], [0, 0, 3]);
  assert.equal(await db.activity.count({ where: { influencerId: known.id, kind: "note" } }), 1);
});

test("a gift whose content never came is closed as No content delivered, after the campaign's grace period, and shows on the record", async () => {
  const { runAutomations } = await import("@/lib/automation");
  const { describeTrackRecord, trackRecordFor } = await import("@/lib/track-record");
  const { allowed } = await import("@/lib/brand-scope");
  const { campaign } = await makeUserAndCampaign("no-content", ["home decor"]);
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);

  // Campaign default: closed 30 days after the content was due.
  const silent = await makeCreator(campaign.id, "nocontent_silent", { status: "content_expected", contentDueAt: ago(31) });
  const recent = await makeCreator(campaign.id, "nocontent_recent", { status: "content_expected", contentDueAt: ago(10) });
  const posted = await makeCreator(campaign.id, "nocontent_posted", { status: "content_posted", contentDueAt: ago(40) });
  const product = await db.product.create({ data: { brandId: "test", sku: "NC-1", title: "Runner", amazonUrl: "https://www.amazon.com/dp/B0TESTTEST" } });
  for (const creator of [silent, recent, posted]) {
    await db.giftOrder.create({
      data: {
        campaignCreatorId: creator.id, productId: product.id, status: "delivered", shipName: "T", address1: "1 St",
        city: "Austin", state: "TX", postalCode: "78701", country: "United States", deliveredAt: ago(45),
      },
    });
  }
  await db.post.create({ data: { campaignCreatorId: posted.id, socialProfileId: (await db.socialProfile.findFirstOrThrow({ where: { handle: "nocontent_posted" } })).id, url: "https://www.instagram.com/p/nocontent1/", postedAt: ago(5) } });

  const summary = await runAutomations("manual", now);
  assert.equal(summary.closedNoContent, 1);
  assert.equal((await readCreator(silent.id)).status, "no_content");
  assert.equal((await readCreator(silent.id)).nextAction, null, "a closed creator has no next action");
  assert.equal((await readCreator(recent.id)).status, "content_expected", "ten days overdue is not long enough");
  assert.equal((await readCreator(posted.id)).status, "content_posted");
  const log = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: silent.id, kind: "status_change" }, include: { user: true } });
  assert.equal(log.automated, true);
  assert.equal(log.user.isSystem, true);
  assert.match(log.body, /No content delivered automatically/);
  // Running it again changes nothing.
  assert.equal((await runAutomations("manual", now)).closedNoContent, 0);

  // The record each person carries into the next decision.
  const scope = allowed({ id: "x", brandId: "test", viewBrand: "test" });
  const records = await trackRecordFor([silent.influencerId, recent.influencerId, posted.influencerId], scope);
  assert.deepEqual(describeTrackRecord(records.get(silent.influencerId)), { text: "Took a gift, never posted", tone: "danger" });
  assert.deepEqual(describeTrackRecord(records.get(recent.influencerId)), { text: "1 gift in progress", tone: "primary" });
  assert.deepEqual(describeTrackRecord(records.get(posted.influencerId)), { text: "1 collaboration posted", tone: "success" });
  assert.equal(records.get(posted.influencerId)?.posts, 1);
  // Another brand's gifts are not part of what this brand sees.
  assert.equal((await trackRecordFor([silent.influencerId], allowed({ id: "x", brandId: "other", viewBrand: "other" }))).size, 0);
});

test("a tracking number opens the right carrier's page", async () => {
  const { trackingUrl } = await import("@/lib/tracking");
  assert.match(trackingUrl("UPS", "1Z999AA10123456784"), /^https:\/\/www\.ups\.com\/track\?.*1Z999AA10123456784/);
  assert.match(trackingUrl(null, "1Z999AA10123456784"), /ups\.com/, "a UPS number is recognised without the carrier name");
  assert.match(trackingUrl("USPS", "9400111899223456789012"), /usps\.com/);
  assert.match(trackingUrl(null, "9400111899223456789012"), /usps\.com/);
  assert.match(trackingUrl("FedEx", "123456789012"), /fedex\.com/);
  assert.match(trackingUrl("Amazon Logistics", "TBA123456789000"), /track\.amazon\.com\/tracking\/TBA123456789000/);
  assert.match(trackingUrl("Some Courier", "ABC-123"), /google\.com\/search\?q=Some%20Courier%20ABC-123%20tracking/);
  assert.doesNotMatch(trackingUrl(null, "<script>"), /<script>/, "the number is always encoded");
});

test("no page or action opens a brand's record by its id alone", async () => {
  // A lookup by id cannot carry a brand filter. Pages and actions must use findFirst with the
  // person's scope spread into it (see src/lib/brand-scope.ts), so the other brand's record is not found.
  const byIdAlone = /\bdb\.(campaign|campaignCreator|influencer|giftOrder)\.findUnique(OrThrow)?\(/;
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? files(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
    });

  const offenders = [...files("src/actions"), ...files(path.join("src", "app", "(app)"))].flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, index) => (byIdAlone.test(line) ? [`${file}:${index + 1}`] : [])),
  );
  assert.deepEqual(offenders, [], "these lookups are not limited to the signed-in person's brand");
});

test("a selection link is random, lasts 14 days, works once, and is replaced when reissued", async () => {
  const { ensureSelectionUrl, newSelectionToken, selectionLinkExpired, SELECTION_LINK_DAYS } = await import("@/lib/selection");
  const { recordSelection } = await import("@/lib/selection-flow");
  const { campaign } = await makeUserAndCampaign("links", ["home decor"]);
  const product = await db.product.create({ data: { brandId: "test", sku: "L-1", title: "Runner", stock: 3, amazonUrl: "https://www.amazon.com/dp/B0LINKTEST" } });
  const address = usAddress({ shipName: "Lena Example", address1: "2 Oak St", city: "Denver", state: "CO", postalCode: "80201" });

  // 24 random bytes: 192 bits, never the same twice.
  assert.ok(Buffer.from(newSelectionToken(), "base64url").length >= 16);
  assert.notEqual(newSelectionToken(), newSelectionToken());

  // Issued: valid for 14 days from now, and the same link while it is valid.
  const fresh = await makeCreator(campaign.id, "link_fresh", { status: "interested" });
  const url = await ensureSelectionUrl(fresh.id);
  const issued = await readCreator(fresh.id);
  assert.ok(url.endsWith(`/select/${issued.selectionToken}`));
  const days = (issued.selectionExpiresAt!.getTime() - Date.now()) / DAY_MS;
  assert.ok(days > SELECTION_LINK_DAYS - 0.01 && days <= SELECTION_LINK_DAYS, `expires in ${days} days`);
  assert.equal(await ensureSelectionUrl(fresh.id), url);

  // Expired: refused, and reissuing gives a different token.
  await db.campaignCreator.update({ where: { id: fresh.id }, data: { selectionExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await recordSelection(issued.selectionToken!, product.id, address, "lena@example.com")).ok, false);
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: fresh.id } }), 0);
  const reissued = await ensureSelectionUrl(fresh.id);
  assert.notEqual(reissued, url);

  // Used: the token is dropped, so the same address answers nothing afterwards.
  const current = await readCreator(fresh.id);
  assert.equal((await recordSelection(current.selectionToken!, product.id, address, "lena@example.com")).ok, true);
  const after = await readCreator(fresh.id);
  assert.equal(after.selectionToken, null);
  assert.ok(after.selectionUsedAt);
  assert.equal(selectionLinkExpired(after), true);
  assert.equal((await recordSelection(current.selectionToken!, product.id, address, "lena@example.com")).ok, false);
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: fresh.id } }), 1);
});

test("shipping details are stored encrypted and read back only through the key", async () => {
  const { seal, open, openAddress, addressEncryptionEnabled } = await import("@/lib/address-crypto");
  assert.equal(addressEncryptionEnabled(), true);
  const sealed = seal("1 Main St");
  assert.ok(sealed.startsWith("enc:v1:"));
  assert.notEqual(seal("1 Main St"), sealed, "a fresh random nonce every time");
  assert.equal(open(sealed), "1 Main St");
  assert.equal(open("Address not recorded"), "Address not recorded", "older plain rows pass through");
  assert.throws(() => open(sealed.slice(0, -3) + "AAA"), "a tampered value is refused");

  // What the selection test wrote is unreadable in the database and readable on the page.
  const order = await db.giftOrder.findFirstOrThrow({ where: { shipName: { startsWith: "enc:v1:" } } });
  assert.doesNotMatch(order.address1, /Main St|Oak St/);
  assert.match(openAddress(order).shipName, /Example$/);
});

test("the public selection pages are rate limited per caller, and nothing readable is stored", async () => {
  const { hitRateLimit, isRateLimited, RATE_LIMITS } = await import("@/lib/rate-limit");
  const rule = { name: "test-rule", max: 2, windowMs: 60_000 };
  assert.equal(await hitRateLimit(rule, "1.2.3.4"), false);
  assert.equal(await hitRateLimit(rule, "1.2.3.4"), false);
  assert.equal(await hitRateLimit(rule, "1.2.3.4"), true, "the third request inside the window is refused");
  assert.equal(await isRateLimited(rule, "5.6.7.8"), false, "another caller is not affected");
  assert.ok(RATE_LIMITS.selectionMiss.max < RATE_LIMITS.selectionView.max, "guessing links is limited more tightly than opening them");
  const hit = await db.rateLimitHit.findFirstOrThrow();
  assert.doesNotMatch(hit.key, /1\.2\.3\.4|test-rule/);
});

test("YouTube discovery stops at 80% of the daily quota, counting every run of the day", async () => {
  const { runDiscovery } = await import("@/lib/discovery");
  const { youtubeBudget, pacificDayStart } = await import("@/lib/youtube-quota");
  assert.ok(pacificDayStart(new Date()).getTime() <= Date.now());
  assert.deepEqual(await youtubeBudget(), { daily: 350, limit: 280, usedToday: 0, remaining: 280 });

  const { user, campaign } = await makeUserAndCampaign("youtube-quota", ["linen", "quilt", "cushion"]);
  const first = await runDiscovery({ campaignId: campaign.id, source: "youtube", userId: user.id });
  const report = first.report as { searches: { keyword: string }[]; searchesSkippedForBudget: string[]; channelsFetched: number; uploadsRead: number };
  assert.deepEqual(report.searches.map((row) => row.keyword), ["linen", "quilt"], "two searches fit under the allowance");
  assert.deepEqual(report.searchesSkippedForBudget, ["cushion"], "the third would cross 80% and is not made");
  assert.equal(first.status, "stopped_quota");
  assert.match(first.note ?? "", /80% of the YouTube daily quota/);
  assert.equal(first.found, 4, "the channels of the two searches were still read");
  assert.equal(first.added, 4);
  assert.equal(report.uploadsRead, 4);
  assert.equal(first.quotaUsed, 200 + 1 + 4 * 2, "two searches, one channels call, and for each of four channels the uploads read plus the video numbers");
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, status: "discovered" } }), 4);

  // The ledger counts that run: a second run today has no room for a single search.
  assert.equal((await youtubeBudget()).remaining, 280 - 209);
  const { campaign: another } = await makeUserAndCampaign("youtube-quota-2", ["napkin"]);
  const second = await runDiscovery({ campaignId: another.id, source: "youtube", userId: user.id });
  assert.equal(second.status, "stopped_quota");
  assert.equal(second.found, 0);
  assert.equal(second.quotaUsed, 0, "nothing was spent once the allowance was used up");
  const stored = await db.discoveryRun.findUniqueOrThrow({ where: { id: second.runId } });
  assert.equal(stored.status, "stopped_quota");
  assert.match(stored.note ?? "", /80%/);
});

test("Instagram posts Meta will not attribute wait for a handle, then pass dedupe and the do-not-contact list", async () => {
  const { runDiscovery, pendingPosts, attributePost, dismissPost } = await import("@/lib/discovery");
  // The hashtag-limit test used up the week's 30 tags; this test needs one.
  await db.hashtag.deleteMany();
  await db.suppression.create({ data: { platform: "instagram", handle: "blocked_handle", reason: "asked us to stop" } });
  const { user, campaign } = await makeUserAndCampaign("meta-fallback", ["block print"]);

  graphCalls.length = 0;
  const summary = await runDiscovery({ campaignId: campaign.id, source: "meta_free", userId: user.id });
  assert.equal(summary.status, "completed");
  assert.equal(summary.added, 1, "the one post with a named author became a creator");
  const report = summary.report as { hashtags: { tag: string; hashtagId: string | null; posts: number }[]; oembed: { calls: number; withAuthor: number; withoutAuthor: number }; businessDiscovery: { attempted: number; succeeded: number }; pending: unknown[] };
  assert.deepEqual(report.hashtags, [{ tag: "blockprint", hashtagId: "17841blockprint", posts: 4 }]);
  assert.deepEqual(report.oembed, { calls: 4, withAuthor: 1, withoutAuthor: 3, failed: 0 });
  assert.deepEqual(report.businessDiscovery, { attempted: 1, succeeded: 1 });
  assert.equal(report.pending.length, 3, "three posts wait for a reviewer");
  assert.equal((await db.hashtag.count({ where: { tag: "blockprint" } })), 1, "the hashtag counted against the 7-day allowance");
  assert.match(summary.note ?? "", /3 are waiting in the review queue/);

  const waiting = await pendingPosts(campaign.id);
  assert.equal(waiting.length, 3);
  const [one, two, three] = waiting.map((item) => item.post.permalink);

  // A new handle: looked up, added as Discovered with stats.
  const added = await attributePost({ runId: summary.runId, permalink: one, handle: "@fresh_handle", userId: user.id, userName: user.name });
  assert.deepEqual(added, { ok: true, outcome: "added", statsFound: true });
  const fresh = await db.socialProfile.findUniqueOrThrow({ where: { platform_handle: { platform: "instagram", handle: "fresh_handle" } }, include: { influencer: { include: { campaigns: true } } } });
  assert.equal(fresh.followers, 5000);
  assert.equal(fresh.influencer.campaigns[0]?.status, "discovered");

  // A handle already in the portal: nothing new is created.
  const before = await db.influencer.count();
  const known = await attributePost({ runId: summary.runId, permalink: two, handle: "known_author_x", userId: user.id, userName: user.name });
  assert.equal(known.ok && known.outcome, "known");
  assert.equal(await db.influencer.count(), before);

  // A handle on the do-not-contact list: refused, nothing created.
  const blocked = await attributePost({ runId: summary.runId, permalink: three, handle: "blocked_handle", userId: user.id, userName: user.name });
  assert.equal(blocked.ok && blocked.outcome, "blocked");
  assert.equal(await db.socialProfile.count({ where: { handle: "blocked_handle" } }), 0);

  assert.equal((await pendingPosts(campaign.id)).length, 0, "every post was dealt with");
  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: summary.runId } });
  const final = run.report as { attributed: { outcome: string }[] };
  assert.deepEqual(final.attributed.map((row) => row.outcome), ["added", "known", "blocked"]);
  assert.equal(await dismissPost({ runId: summary.runId, permalink: one }), false, "a post already handled cannot be dismissed twice");
});

test("scoring runs in slices the job tick can continue, records cost and the prompt version, and a brand version takes over", async () => {
  const { startScoring, scoringSlice, scoreCampaign, BATCH_SIZE } = await import("@/lib/scoring");
  const { tickJobs } = await import("@/lib/jobs");
  const { activePromptFor, createPromptVersion, buildSystemPrompt, DEFAULT_WEIGHTS } = await import("@/lib/scoring-prompts");
  const { user, campaign } = await makeUserAndCampaign("slices", ["home decor"]);
  for (let index = 0; index < 5; index += 1) await makeCreator(campaign.id, `slice_${index}`, { status: "discovered" });

  const runId = await startScoring({ campaignId: campaign.id, userId: user.id });
  // Someone else holds the run: a slice does no work and says it is still running.
  await db.scoringRun.update({ where: { id: runId }, data: { lockedUntil: new Date(Date.now() + 60_000) } });
  const held = await scoringSlice(runId);
  assert.equal(held.status, "running");
  assert.equal(held.totals.scored, 0);
  await db.scoringRun.update({ where: { id: runId }, data: { lockedUntil: null } });

  // The tick continues the run one slice at a time until it is done.
  let ticks = 0;
  for (; ticks < 10; ticks += 1) {
    const tick = await tickJobs();
    if (tick.scoring.find((row) => row.runId === runId)?.done) break;
  }
  assert.ok(ticks >= Math.ceil(5 / BATCH_SIZE) - 1, "more than one slice was needed");
  const run = await db.scoringRun.findUniqueOrThrow({ where: { id: runId } });
  assert.equal(run.status, "completed");
  assert.equal(run.scored, 5);
  assert.equal(run.promptVersion, "fit-v1");
  assert.ok(Number(run.estimatedCostUsd) > 0, "a cost estimate is recorded");
  assert.equal(run.cursor, null);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, status: "scored" } }), 5);

  // A brand version of the prompt: saved, active, carried into the next run's assessments.
  const weights = { ...DEFAULT_WEIGHTS, relevance: 40, usAudience: 10 };
  await createPromptVersion({ brandId: "test", guidance: "Judge creators for a test brand that sells block-printed linens in the US.", weights, note: "test", userId: user.id });
  const active = await activePromptFor("test");
  assert.equal(active.label, "test:v1");
  assert.match(active.systemPrompt, /Relevance to the campaign brief and niche keywords: 40 points/);
  assert.equal(buildSystemPrompt(active.guidance, weights), active.systemPrompt);
  await makeCreator(campaign.id, "slice_after_version", { status: "discovered" });
  const again = await scoreCampaign(campaign.id, user.id);
  assert.equal(again.status, "completed");
  assert.equal(again.promptVersion, "test:v1");
  const latest = await db.fitAssessment.findFirstOrThrow({ where: { campaignCreator: { campaignId: campaign.id } }, orderBy: { createdAt: "desc" } });
  assert.equal(latest.promptVersion, "test:v1");
  assert.equal(latest.scoringPromptId, active.id);
});

test("the job tick sleeps at night, skips the login middleware, and returns at once when nothing is running", async () => {
  const { tickJobs } = await import("@/lib/jobs");

  // Every run costs Netlify credits, so the schedule covers Indian working hours only, every ten minutes.
  const source = readFileSync("netlify/functions/job-tick.mts", "utf8");
  const schedule = /schedule:\s*"([^"]+)"/.exec(source)?.[1] ?? "";
  const [minute, hour] = schedule.split(" ");
  assert.equal(minute, "*/10", "every ten minutes");
  const [from, to] = hour.split("-").map(Number);
  assert.ok(from >= 2 && to <= 15, `UTC hours ${hour} stay inside 07:30 to 21:30 IST`);

  // The scheduler endpoints check CRON_SECRET themselves; the middleware would only add a billed edge request.
  const middleware = readFileSync("src/middleware.ts", "utf8");
  assert.ok(middleware.includes("api/cron|"), "the matcher leaves out /api/cron");

  // Nothing free to work on: the tick reports an empty summary.
  const running = { status: "running" as const, OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date() } }] };
  const held = new Date(Date.now() + 60_000);
  const [discoveryIds, scoringIds] = await Promise.all([
    db.discoveryRun.findMany({ where: running, select: { id: true } }),
    db.scoringRun.findMany({ where: running, select: { id: true } }),
  ]);
  await db.discoveryRun.updateMany({ where: { id: { in: discoveryIds.map((row) => row.id) } }, data: { lockedUntil: held } });
  await db.scoringRun.updateMany({ where: { id: { in: scoringIds.map((row) => row.id) } }, data: { lockedUntil: held } });
  try {
    assert.deepEqual(await tickJobs(), { discovery: [], scoring: [], skipped: 0 });
  } finally {
    await db.discoveryRun.updateMany({ where: { id: { in: discoveryIds.map((row) => row.id) } }, data: { lockedUntil: null } });
    await db.scoringRun.updateMany({ where: { id: { in: scoringIds.map((row) => row.id) } }, data: { lockedUntil: null } });
  }
});

test("the outreach figures mean the same thing everywhere", async () => {
  const { personStats, brandTargets, replyRate, weeklyStats } = await import("@/lib/outreach-stats");
  const { user: anna, campaign } = await makeUserAndCampaign("outreach", ["home decor"]);
  const ben = await db.user.create({ data: { name: "Ben", email: "ben-outreach@example.com", passwordHash: "x", role: "marketer", brandId: "test" } });
  const followUp = await db.template.create({ data: { name: "Follow-up test", purpose: "followup", body: "Hi {name}" } });
  const first = await makeCreator(campaign.id, "outreach_one", { status: "contacted", ownerId: anna.id });
  const second = await makeCreator(campaign.id, "outreach_two", { status: "contacted", ownerId: anna.id });
  const now = new Date();
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
  await db.message.createMany({
    data: [
      { campaignCreatorId: first.id, userId: anna.id, channel: "dm", direction: "outbound", body: "hello", sentAt: at(50) },
      { campaignCreatorId: first.id, userId: anna.id, channel: "dm", direction: "outbound", body: "following up", templateId: followUp.id, sentAt: at(40) },
      { campaignCreatorId: second.id, userId: anna.id, channel: "dm", direction: "outbound", body: "hello", sentAt: at(30) },
      { campaignCreatorId: first.id, userId: anna.id, channel: "dm", direction: "inbound", body: "yes please", sentAt: at(20) },
      { campaignCreatorId: second.id, userId: ben.id, channel: "dm", direction: "outbound", body: "hi", sentAt: at(10) },
    ],
  });
  await db.activity.create({ data: { userId: anna.id, kind: "status_change", campaignCreatorId: first.id, body: "Status changed from Replied to Agreed." } });

  const stats = await personStats({ from: at(60), to: new Date(now.getTime() + 60_000) }, { id: campaign.id });
  const annaRow = stats.find((row) => row.userId === anna.id)!;
  const benRow = stats.find((row) => row.userId === ben.id)!;
  assert.deepEqual(
    { messages: annaRow.messages, creators: annaRow.creators, replies: annaRow.replies, followUps: annaRow.followUps, agreed: annaRow.agreed },
    { messages: 3, creators: 2, replies: 1, followUps: 1, agreed: 1 },
  );
  assert.equal(replyRate(annaRow), 50, "replies divided by distinct creators messaged, not by messages");
  assert.deepEqual({ messages: benRow.messages, creators: benRow.creators, replies: benRow.replies }, { messages: 1, creators: 1, replies: 0 });
  assert.equal(replyRate(benRow), 0);
  assert.equal(replyRate({ replies: 0, creators: 0 }), null);

  assert.deepEqual(await brandTargets(["test"]), new Map([["test", { daily: 20, weekly: 100, weeklyGifts: 100, creatorConnectionsUrl: null }]]), "defaults until the team sets targets");
  await db.brandSettings.create({ data: { brandId: "test", dailyMessageTarget: 15, weeklyMessageTarget: 60 } });
  assert.deepEqual((await brandTargets(["test"])).get("test"), { daily: 15, weekly: 60, weeklyGifts: 100, creatorConnectionsUrl: null });

  const weeks = await weeklyStats({ id: campaign.id }, 8);
  assert.equal(weeks.length, 8);
  assert.ok(weeks[0].people.some((row) => row.userId === anna.id), "this week lists Anna");
});

test("after delivery the touches come in order, each waiting until a message was logged for it", async () => {
  const { nextActionFor, deliverySteps, suggestedTemplate } = await import("@/lib/next-action");
  const timings = { followUpAfterDays: 4, maxFollowUps: 2, closeAfterDays: 7, arrivalCheckDays: 3, selectionWaitDays: 5, deliveryWaitDays: 10, contentReminderDays: 7, contentDueDays: 14, noContentAfterDays: 30 };
  const delivered = new Date("2026-10-01T12:00:00Z");
  const day = (days: number) => new Date(delivered.getTime() + days * DAY_MS);
  const base = { status: "content_expected" as const, followUpsSent: 0, selectionSentAt: null, contentDueAt: day(14), reengageAfter: null, gift: { status: "delivered" as const, shippedAt: day(-5), deliveredAt: delivered } };

  assert.deepEqual(deliverySteps(delivered, timings).map((step) => [step.action, step.purpose]), [
    ["Send the delivery note", "delivered"],
    ["Ask whether everything arrived", "arrival"],
    ["Send a content reminder", "reminder"],
    ["Check the agreed posting date", "deadline"],
  ]);

  // Delivery day: the note is due now, nothing has been sent since delivery.
  const noteDue = nextActionFor({ ...base, lastContactedAt: day(-6) }, timings, day(0.1));
  assert.deepEqual([noteDue.action, noteDue.waitingOn], ["Send the delivery note", "team"]);
  assert.equal(suggestedTemplate("content_expected", noteDue.action), "delivered");

  // Note sent on day 0: nothing until day 3, then the arrival check.
  const waiting = nextActionFor({ ...base, lastContactedAt: day(0.2) }, timings, day(1));
  assert.deepEqual([waiting.action, waiting.waitingOn, waiting.dueAt?.getTime()], ["Waiting for content", "creator", day(3).getTime()]);
  const arrival = nextActionFor({ ...base, lastContactedAt: day(0.2) }, timings, day(3.5));
  assert.deepEqual([arrival.action, suggestedTemplate("content_expected", arrival.action)], ["Ask whether everything arrived", "arrival"]);

  // Arrival check sent: the reminder waits for day 7, then the posting-date check for day 14.
  const reminder = nextActionFor({ ...base, lastContactedAt: day(3.6) }, timings, day(8));
  assert.deepEqual([reminder.action, suggestedTemplate("content_expected", reminder.action)], ["Send a content reminder", "reminder"]);
  const deadline = nextActionFor({ ...base, lastContactedAt: day(7.5) }, timings, day(15));
  assert.deepEqual([deadline.action, suggestedTemplate("content_expected", deadline.action)], ["Check the agreed posting date", "deadline"]);

  // A touch the team skipped gives way to the later one once its day comes.
  const skipped = nextActionFor({ ...base, lastContactedAt: day(-6) }, timings, day(9));
  assert.equal(skipped.action, "Send a content reminder");

  // Every touch done: wait quietly; the no-content timer closes it in its own time.
  const done = nextActionFor({ ...base, lastContactedAt: day(14.5) }, timings, day(20));
  assert.deepEqual([done.action, done.waitingOn, done.dueAt], ["Waiting for content", "creator", null]);

  // Without a delivery date the old behaviour holds.
  const undelivered = nextActionFor({ ...base, lastContactedAt: day(-6), gift: { status: "shipped" as const, shippedAt: day(-5), deliveredAt: null } }, timings, day(1));
  assert.equal(undelivered.action, "Waiting for content");
});

test("the performance dashboard resolves periods in the app zone and counts what happened inside them", async () => {
  const { resolvePeriod, figuresFor, previousPeriod, bucketsFor } = await import("@/lib/performance-stats");
  const { startOfWeekInZone, startOfMonthInZone, dayValueInZone } = await import("@/lib/format");
  const now = new Date();
  assert.equal(resolvePeriod("this-week", undefined, undefined, now).from.getTime(), startOfWeekInZone(now).getTime());
  assert.equal(resolvePeriod("this-month", undefined, undefined, now).from.getTime(), startOfMonthInZone(now).getTime());
  const lastMonth = resolvePeriod("last-month", undefined, undefined, now);
  assert.equal(lastMonth.to.getTime(), startOfMonthInZone(now).getTime());
  assert.ok(lastMonth.from < lastMonth.to);
  const custom = resolvePeriod("custom", "2026-09-01", "2026-09-30", now);
  assert.equal(dayValueInZone(custom.from), "2026-09-01");
  assert.equal(dayValueInZone(new Date(custom.to.getTime() - 1)), "2026-09-30");
  assert.equal(resolvePeriod("custom", "nonsense", "2026-09-30", now).key, "this-week", "bad dates fall back to this week");
  assert.equal(resolvePeriod("anything", undefined, undefined, now).key, "this-week");
  const before = previousPeriod(custom);
  assert.equal(before.to.getTime(), custom.from.getTime());

  // Figures: one of each event inside the period, one outside.
  const { user, campaign } = await makeUserAndCampaign("performance", ["home decor"]);
  const inside = new Date("2026-09-15T10:00:00Z");
  const outside = new Date("2026-08-15T10:00:00Z");
  const a = await makeCreator(campaign.id, "perf_one", { status: "content_posted", createdAt: inside });
  const b = await makeCreator(campaign.id, "perf_two", { status: "no_content", createdAt: outside });
  await db.activity.createMany({
    data: [
      { userId: user.id, kind: "status_change", campaignCreatorId: a.id, body: "Status changed from Approved to Contacted.", createdAt: inside },
      { userId: user.id, kind: "status_change", campaignCreatorId: a.id, body: "Status changed from Replied to Agreed.", createdAt: inside },
      { userId: user.id, kind: "status_change", campaignCreatorId: b.id, body: "Status changed from Content expected to No content delivered.", createdAt: inside, automated: true },
      { userId: user.id, kind: "status_change", campaignCreatorId: b.id, body: "Status changed from Approved to Contacted.", createdAt: outside },
    ],
  });
  const product = await db.product.create({ data: { brandId: "test", sku: "PERF-1", title: "Runner", stock: 1 } });
  await db.giftOrder.create({ data: { campaignCreatorId: a.id, productId: product.id, status: "delivered", shipName: "x", address1: "x", city: "x", state: "x", postalCode: "x", country: "United States", createdAt: inside, shippedAt: inside, deliveredAt: inside } });
  await db.message.createMany({ data: [{ campaignCreatorId: a.id, userId: user.id, channel: "dm", direction: "outbound", body: "hi", sentAt: inside }, { campaignCreatorId: a.id, userId: user.id, channel: "dm", direction: "inbound", body: "yes", sentAt: inside }] });
  const profile = await db.socialProfile.findFirstOrThrow({ where: { influencerId: a.influencerId } });
  await db.post.create({ data: { campaignCreatorId: a.id, socialProfileId: profile.id, url: "https://www.instagram.com/p/perf1/", createdAt: inside } });
  // A second post by the same creator counts the creator once; a post that went up in August but was added in September counts in August.
  await db.post.create({ data: { campaignCreatorId: a.id, socialProfileId: profile.id, url: "https://www.instagram.com/p/perf2/", postedAt: inside, createdAt: inside } });
  const profileB = await db.socialProfile.findFirstOrThrow({ where: { influencerId: b.influencerId } });
  await db.post.create({ data: { campaignCreatorId: b.id, socialProfileId: profileB.id, url: "https://www.instagram.com/p/perf3/", postedAt: outside, createdAt: inside } });
  await db.campaignCreator.update({ where: { id: a.id }, data: { repliedAt: inside } });

  const figures = await figuresFor(custom, { id: campaign.id });
  assert.deepEqual(figures, {
    creatorsAdded: 1,
    messages: 1,
    replies: 1,
    contacted: 1,
    replied: 1,
    agreed: 1,
    giftsOrdered: 1,
    giftPickers: 1,
    giftsShipped: 1,
    giftsDelivered: 1,
    deliveredCreators: 1,
    posted: 1,
    completed: 0,
    noContent: 1,
    contentRate: 50,
  });
  const buckets = await bucketsFor(custom, { id: campaign.id });
  assert.ok(buckets.length >= 4 && buckets.length <= 6, "September splits into weeks");
  assert.equal(buckets.reduce((sum, bucket) => sum + bucket.figures.posted, 0), 1);
  const empty = await figuresFor(previousPeriod(custom), { id: campaign.id });
  assert.equal(empty.contacted, 1, "the August contact falls in the previous period");
  assert.equal(empty.posted, 1, "the post that went up in August counts in August");
});

test("Creator Connections creators are reached inside Amazon first, then by DM or email, and Amazon messages count like any other", async () => {
  const { destinationsFor, defaultDestination, pickTemplate, mailtoFor } = await import("@/lib/channels");
  const { personStats } = await import("@/lib/outreach-stats");
  const profiles = [{ id: "p1", platform: "instagram" as const, handle: "maya" }];

  // Nothing to reach them on: no button. All three: DM, Amazon, email, in that order.
  assert.deepEqual(destinationsFor({ profiles: [] }), []);
  const all = destinationsFor({ profiles, email: "maya@example.com", amazonCreator: true });
  assert.deepEqual(all.map((destination) => destination.channel), ["dm", "amazon", "email"]);
  // Not yet contacted: Amazon first, where they applied. Once in conversation: the DM.
  assert.equal(defaultDestination(all, "approved")?.channel, "amazon");
  assert.equal(defaultDestination(all, "contacted")?.channel, "dm");
  assert.equal(defaultDestination(destinationsFor({ profiles: [], email: "x@y.z" }), "approved")?.channel, "email");

  // Templates named Amazon are used only in the Amazon thread.
  const templates = [
    { id: "a", name: "First message", purpose: "first" },
    { id: "b", name: "Amazon: first message", purpose: "first" },
    { id: "c", name: "Follow-up", purpose: "followup" },
  ];
  assert.equal(pickTemplate(templates, "first", "amazon")?.id, "b");
  assert.equal(pickTemplate(templates, "first", "dm")?.id, "a");
  assert.equal(pickTemplate(templates, "followup", "amazon")?.id, "c");
  assert.equal(mailtoFor("maya@example.com", "A gift", "Hi Maya"), "mailto:maya%40example.com?subject=A%20gift&body=Hi%20Maya");

  // An Amazon message is stored on its own channel and counts in the outreach figures like a DM.
  const { user, campaign } = await makeUserAndCampaign("amazon-channel", ["home"]);
  const creator = await makeCreator(campaign.id, "amazon_creator", { status: "contacted", lastContactedAt: new Date() });
  await db.message.create({ data: { campaignCreatorId: creator.id, userId: user.id, channel: "amazon", direction: "outbound", body: "Hi via Amazon" } });
  const stats = await personStats({ from: new Date(Date.now() - DAY_MS), to: new Date(Date.now() + 60_000) }, { id: campaign.id });
  assert.equal(stats.find((row) => row.userId === user.id)?.messages, 1);
});

test("Rachna greets once a day, obeys the tips toggle, and never sits on a button or a field", async () => {
  const { greetingDue, tipsAllowed, placeBubble, greetingFor, nudgeFor, tourKeyFor } = await import("@/lib/rachna");

  // Once per day: the first visit greets, the second does not, tomorrow does again.
  assert.equal(greetingDue(null, "2026-10-23"), true);
  assert.equal(greetingDue("2026-10-23", "2026-10-23"), false);
  assert.equal(greetingDue("2026-10-22", "2026-10-23"), true);

  // The toggle silences everything but the tour.
  assert.equal(tipsAllowed(false, "greeting"), false);
  assert.equal(tipsAllowed(false, "nudge"), false);
  assert.equal(tipsAllowed(false, "milestone"), false);
  assert.equal(tipsAllowed(false, "tour"), true);
  assert.equal(tipsAllowed(true, "nudge"), true);

  // Placement: below the anchor when free; moved when a blocked element sits there; the corner when nothing fits.
  const anchor = { x: 100, y: 100, w: 800, h: 40 };
  const size = { w: 400, h: 140 };
  const viewport = { w: 1400, h: 900 };
  const free = placeBubble({ anchor, size, viewport, blocked: [] });
  assert.equal(free.placement, "below");
  const belowButton = { x: 160, y: 160, w: 80, h: 32 };
  const moved = placeBubble({ anchor, size, viewport, blocked: [belowButton] });
  assert.notEqual(moved.placement, "below");
  const movedRect = { x: moved.x, y: moved.y, ...size };
  assert.ok(!(movedRect.x < belowButton.x + belowButton.w && movedRect.x + movedRect.w > belowButton.x && movedRect.y < belowButton.y + belowButton.h && movedRect.y + movedRect.h > belowButton.y), "the bubble is not over the blocked element");
  const everywhere = [{ x: 0, y: 0, w: 1400, h: 700 }];
  assert.equal(placeBubble({ anchor, size, viewport, blocked: everywhere }).placement, "corner");
  assert.equal(placeBubble({ anchor: null, size, viewport, blocked: [] }).placement, "corner");

  // The copy is built from the counts, dropping a clause whose count is zero.
  assert.equal(greetingFor("Preeti", { replies: 2, parcels: 1, total: 9 }, 9).text, "Morning, Preeti! 2 replies first, then 1 parcel check.");
  assert.equal(greetingFor("Preeti", { replies: 1, parcels: 0, total: 3 }, 9).text, "Morning, Preeti! 1 reply first.");
  assert.equal(greetingFor("Preeti", { replies: 0, parcels: 0, total: 0 }, 9).pose, "think");
  // She matches the page's own greeting through the day.
  assert.equal(greetingFor("Preeti", { replies: 1, parcels: 0, total: 3 }, 14).text, "Afternoon, Preeti! 1 reply first.");
  assert.equal(greetingFor("Preeti", { replies: 1, parcels: 0, total: 3 }, 19).text, "Evening, Preeti! 1 reply first.");
  // Late at night is still evening; morning starts at five.
  assert.equal(greetingFor("Preeti", { replies: 1, parcels: 0, total: 3 }, 2).text, "Evening, Preeti! 1 reply first.");
  assert.equal(nudgeFor("agreed")?.text, "Send the selection link, one click.");
  assert.equal(nudgeFor("content_expected", { arrivalDays: 3 })?.text, "Delivery note today, arrival check in 3 days. I'll remind you.");
  assert.equal(nudgeFor("content_posted")?.pose, "cheer");
  assert.equal(nudgeFor("contacted"), null);
  assert.equal(tourKeyFor("/campaigns/abc"), "pipeline");
  assert.equal(tourKeyFor("/campaigns/abc/review"), null);
});

test("Home greets on the team's clock: morning from 5, afternoon from noon, evening from 5 pm and through the night", async () => {
  const { hourInZone, timeOfDay } = await import("@/lib/format");
  const rachna = await import("@/lib/rachna");

  // The hour is read in the team's zone (APP_TIME_ZONE, IST on the live site), never the server's or the computer's.
  const zone = process.env.APP_TIME_ZONE?.trim() || "UTC";
  const noonUtc = new Date("2026-10-28T12:00:00Z");
  assert.equal(hourInZone(noonUtc), Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: zone }).format(noonUtc)) % 24);

  const expected: Record<number, string> = { 0: "Evening", 2: "Evening", 4: "Evening", 5: "Morning", 9: "Morning", 11: "Morning", 12: "Afternoon", 16: "Afternoon", 17: "Evening", 21: "Evening", 23: "Evening" };
  for (const [hour, part] of Object.entries(expected)) assert.equal(rachna.timeOfDay(Number(hour)), part, `${hour}:00`);

  // The page heading and Rachna's note never disagree, at any minute of the day.
  for (let minutes = 0; minutes < 24 * 60; minutes += 30) {
    const at = new Date(Date.UTC(2026, 9, 28, 0, minutes));
    assert.equal(timeOfDay(at), rachna.timeOfDay(hourInZone(at)).toLowerCase(), at.toISOString());
  }
});

test("Rachna's quests, moods and pick come from the real counts", async () => {
  const { questsFor, dayCleared, questProgress, moodFor, pickFor, pickReason, INTRO } = await import("@/lib/rachna");

  // Quests measure the day against where it began; messages count up to the daily target.
  const start = { replies: 3, parcels: 1, approvals: 0, todaySent: 0, dailyTarget: 20, hot: 0 };
  const midday = questsFor({ replies: 1, parcels: 1, approvals: 0, todaySent: 5, dailyTarget: 20, hot: 0 }, start);
  assert.deepEqual(
    midday.map((quest) => [quest.key, quest.done, quest.total]),
    [
      ["replies", 2, 3],
      ["messages", 5, 20],
      ["parcels", 0, 1],
    ],
  );
  assert.equal(midday[0].label, "Reply to 3 creators");
  assert.equal(dayCleared(midday), false);
  assert.equal(questProgress(midday), 7 / 24);
  // A queue that grew during the day keeps an honest total; a queue empty all day is not a quest.
  const grown = questsFor({ replies: 5, parcels: 0, approvals: 0, todaySent: 0, dailyTarget: 20, hot: 0 }, start);
  assert.deepEqual([grown[0].done, grown[0].total], [0, 5]);
  assert.equal(grown.some((quest) => quest.key === "approvals"), false);
  // Every quest done clears the day; with nothing to do there are no quests and no false cheer.
  assert.equal(dayCleared(questsFor({ replies: 0, parcels: 0, approvals: 0, todaySent: 20, dailyTarget: 20, hot: 0 }, start)), true);
  // A backlog is not a day: a quest asks for ten at most and names the rest.
  const backlog = questsFor({ replies: 530, parcels: 0, approvals: 0, todaySent: 0, dailyTarget: 0, hot: 0 }, { ...start, replies: 535 });
  assert.deepEqual([backlog[0].label, backlog[0].done, backlog[0].total], ["Reply to 10 creators (535 waiting)", 5, 10]);
  // Hot replies are the first quest of the day.
  const withHot = questsFor({ replies: 2, parcels: 0, approvals: 0, todaySent: 0, dailyTarget: 0, hot: 1 }, { ...start, hot: 2 });
  assert.deepEqual([withHot[0].key, withHot[0].label, withHot[0].done, withHot[0].total], ["hot", "Answer 2 hot replies", 1, 2]);
  const nothing = { replies: 0, parcels: 0, approvals: 0, todaySent: 0, dailyTarget: 0, hot: 0 };
  assert.equal(questsFor(nothing, nothing).length, 0);
  assert.equal(dayCleared([]), false);

  // Her face: worried once anything is three days late, happy with an empty list.
  assert.equal(moodFor({ due: 0, lateMax: 0 }), "happy");
  assert.equal(moodFor({ due: 4, lateMax: 2 }), "idle");
  assert.equal(moodFor({ due: 4, lateMax: 3 }), "worried");

  // The pick: a reply beats a late follow-up; among replies the bigger audience; nothing picks nobody.
  const rows = [
    { queue: "followups", lateDays: 5, followers: 90_000, name: "A" },
    { queue: "replies", lateDays: 0, followers: 1_000, name: "B" },
    { queue: "replies", lateDays: 0, followers: 50_000, name: "C" },
  ];
  assert.equal(pickFor(rows)?.name, "C");
  assert.equal(pickFor([]), null);
  assert.equal(pickReason({ queue: "replies", lateDays: 0 }), "Replied, waiting for you");
  assert.equal(pickReason({ queue: "followups", lateDays: 2 }), "Follow-up due · 2 days late");

  // Her hello after sign-in.
  assert.match(INTRO.text, /^Hare Krishna! I'm Rachna/);
  assert.equal(INTRO.pose, "cheer");
});

test("Rachna reads a reply with the built-in rules: class, warmth, fee and questions, and never decides alone", async () => {
  const { readWithRules, feeIn, questionsIn, isReading, WARMTH_OF, SURE, afterReplyLine } = await import("@/lib/reply-reader");
  const { pickFor } = await import("@/lib/rachna");

  // The keen reply from the mockup: gifted, hot, two questions, no fee.
  const keen = readWithRules("Omg I love these tablecloths!! 😍 Which ones can I pick? Also do you ship to Canada? I usually do a reel + 3 stories for gifted collabs.");
  assert.equal(keen.replyClass, "interested_gifted");
  assert.equal(keen.sure, true);
  assert.equal(keen.warmth, "hot");
  assert.deepEqual(keen.questions, ["Which ones can I pick?", "Do you ship to Canada?"]);
  assert.equal(keen.summary, 'Keen on a gifted collab, asks which products, asks "Do you ship to Canada?"');
  assert.equal(keen.fee, null);
  assert.match(keen.summary, /^Keen on a gifted collab/);
  assert.equal(keen.reader, "rules");

  // A fee: rate_requested, warm, the number pulled out.
  const fee = readWithRules("Hi! My rate for a reel is $150, happy to send my media kit.");
  assert.deepEqual([fee.replyClass, fee.warmth, fee.fee], ["rate_requested", "warm", 150]);
  assert.equal(feeIn("around 1,200 USD for the bundle"), 1200);
  assert.equal(feeIn("no numbers here"), null);

  // Declines and parking read cold; affiliate reads warm; a product question alone is product_info.
  assert.deepEqual([readWithRules("Thanks but I'm not interested right now.").replyClass, readWithRules("Thanks but I'm not interested right now.").warmth], ["not_interested", "cold"]);
  assert.equal(readWithRules("Could we circle back after the holidays? Swamped till then.").replyClass, "maybe_later");
  assert.equal(readWithRules("Do you have an affiliate program or a promo code I could share?").replyClass, "interested_affiliate");
  assert.deepEqual([readWithRules("Which products are available to choose from?").replyClass, readWithRules("Which products are available to choose from?").warmth], ["product_info", "hot"]);

  // A question with no other signal needs an answer; a bare "ok" is not sure, so the person picks.
  assert.equal(readWithRules("How long would I have to post after it arrives?").replyClass, "needs_details");
  const unsure = readWithRules("ok");
  assert.equal(unsure.sure, false);
  assert.ok(unsure.confidence < SURE);
  assert.equal(unsure.warmth, null);
  assert.match(unsure.summary, /Not sure/);

  // Questions are tidy and capped at three.
  assert.equal(questionsIn("One? Two? Three? Four?").length, 3);
  assert.deepEqual(questionsIn("Love it. Sure thing!"), []);

  // What the form sends back must look like her reading, or it is dropped.
  assert.equal(isReading(keen), true);
  assert.equal(isReading({ ...keen, replyClass: "nonsense" }), false);
  assert.equal(isReading({ ...keen, confidence: 7 }), false);
  assert.equal(isReading("{}"), false);

  // Warmth follows the class the person confirms, so a hand-logged "interested" is hot too.
  assert.equal(WARMTH_OF.interested_gifted, "hot");
  assert.equal(WARMTH_OF.not_interested, "cold");
  assert.equal(WARMTH_OF.other, null);
  assert.match(afterReplyLine("interested_gifted")?.text ?? "", /selection link/);
  assert.equal(afterReplyLine("other"), null);

  // On Home a hot reply beats a warm one with the bigger audience.
  const rows = [
    { queue: "replies", lateDays: 0, followers: 90_000, name: "Warm", warmth: "warm" as const },
    { queue: "replies", lateDays: 0, followers: 5_000, name: "Hot", warmth: "hot" as const },
  ];
  assert.equal(pickFor(rows)?.name, "Hot");
});

test("the creator card grades a creator from their history and Rachna's verdict follows the figures", async () => {
  const { gradeCreator, rachnaVerdict, contentRate, reachMultiple, engagementRate, monthlySeries, PATIENCE_DAYS } = await import("@/lib/creator-card");
  const now = new Date("2026-10-26T10:00:00Z");
  const days = (n: number) => new Date(now.getTime() - n * DAY_MS);
  const base = { gifts: 0, giftValueUsd: 0, posts: 0, delivered: 0, noContent: 0, pending: 0, reach: 0, engagements: 0, clicks: 0, salesUsd: 0, followers: 20_000, fitScore: null, lastGiftAt: null, amazonTier: null };

  // Nobody we have gifted is "new"; a star needs two posts and 80% delivered.
  assert.equal(gradeCreator(base), "new");
  const star = { ...base, gifts: 2, posts: 3, delivered: 2, reach: 90_000, engagements: 4_500, salesUsd: 240, lastGiftAt: days(40) };
  assert.equal(gradeCreator(star), "star");
  assert.equal(gradeCreator({ ...base, gifts: 1, posts: 1, delivered: 1 }), "good");
  assert.equal(gradeCreator({ ...base, gifts: 3, posts: 1, delivered: 1, noContent: 2 }), "mixed");
  assert.equal(gradeCreator({ ...base, gifts: 1, pending: 1, lastGiftAt: days(3) }), "waiting");
  assert.equal(gradeCreator({ ...base, gifts: 1, noContent: 1 }), "risky");

  // The figures behind the tiles.
  assert.equal(contentRate(star), 100);
  assert.equal(contentRate(base), null);
  assert.equal(reachMultiple(star), 1.5);
  assert.equal(engagementRate(star), 5);

  // Her verdict: the grade's face and line, with the sales and reach flourishes when they exist.
  const verdict = rachnaVerdict(star, now);
  assert.equal(verdict.grade, "star");
  assert.equal(verdict.pose, "cheer");
  assert.match(verdict.text, /^Total gem\. 3 posts from 2 gifts, 100% delivered\./);
  assert.match(verdict.text, /\$240 in Amazon sales/);
  assert.match(verdict.text, /reach 1\.5× the follower count/);
  // Waiting turns into a chase after the patience window.
  assert.match(rachnaVerdict({ ...base, gifts: 1, pending: 1, lastGiftAt: days(3) }, now).text, /Give it till day 21/);
  const late = rachnaVerdict({ ...base, gifts: 1, pending: 1, lastGiftAt: days(PATIENCE_DAYS + 5) }, now);
  assert.equal(late.pose, "worried");
  assert.match(late.text, /Time to chase/);
  assert.match(rachnaVerdict({ ...base, gifts: 1, noContent: 1 }, now).text, /^Took a gift and never posted/);
  assert.match(rachnaVerdict({ ...base, fitScore: 82, amazonTier: "gold" }, now).text, /Fit score 82.*gold creator on Amazon/);

  // Imported collaborations marked posted with no post link still count as delivered content.
  const imported = { ...base, gifts: 1, delivered: 1, lastGiftAt: days(32) };
  assert.equal(gradeCreator(imported), "good");
  assert.match(rachnaVerdict(imported, now).text, /^Solid\. 1 collaboration from 1 gift, 100% delivered\./);
  // Amazon Creator Connections creators can deliver without a gift from us.
  const amazon = { ...base, delivered: 2, amazonTier: "silver" };
  assert.equal(gradeCreator(amazon), "star");
  assert.match(rachnaVerdict(amazon, now).text, /^Total gem\. 2 collaborations without a gift from us, 100% delivered\. Keep them close\./);
  // A no-content outcome without a gift on file is still a warning, not a fresh face.
  assert.equal(gradeCreator({ ...base, noContent: 1 }), "risky");
  // Not gifted yet: she reads the open conversation instead of calling them a fresh face.
  assert.match(rachnaVerdict({ ...base, stage: "replied", dueDays: 22 }, now).text, /^Replied and has been waiting on us for 22 days\. Answer today/);
  assert.equal(rachnaVerdict({ ...base, stage: "replied", dueDays: 22 }, now).pose, "worried");
  assert.match(rachnaVerdict({ ...base, stage: "agreed", dueDays: 0 }, now).text, /^They said yes\. Send the selection link before/);
  assert.match(rachnaVerdict({ ...base, stage: "discovered" }, now).text, /^Fresh face/);

  // The six-month chart counts each gift and post in its month, oldest first.
  const months = monthlySeries([{ at: days(2), kind: "post", reach: 1200, salesUsd: 30 }, { at: days(40), kind: "gift" }, { at: days(400), kind: "gift" }], 6, now);
  assert.equal(months.length, 6);
  assert.deepEqual([months[5].posts, months[5].reach, months[5].salesUsd, months[4].gifts], [1, 1200, 30, 1]);
  assert.equal(months.reduce((sum, point) => sum + point.gifts, 0), 1);
});

test("content storage only signs what it means to: exact file types, safe names, no stepping outside the folder, tamper-proof addresses", async () => {
  const { classifyFile, safeFileName, localPathFor, presignUpload, presignView, verifyLocalGrant, storageMode, isAllowedType, MAX_FILE_BYTES } = await import("@/lib/content-storage");

  // Tests run outside production, so files go to the local folder; production without bucket keys has no storage at all.
  assert.equal(storageMode(), "local");

  assert.deepEqual(classifyFile("Reel.MOV", ""), { kind: "video", contentType: "video/quicktime" });
  assert.deepEqual(classifyFile("IMG_0042.HEIC", "application/octet-stream"), { kind: "photo", contentType: "image/heic" });
  assert.deepEqual(classifyFile("clip.mp4", "video/mp4"), { kind: "video", contentType: "video/mp4" });
  // Only exact types from the fixed list are ever stored; a dressed-up type falls back to the extension or is refused.
  assert.equal(classifyFile("logo.svg", "image/svg+xml"), null, "SVG can carry script; not accepted");
  assert.equal(classifyFile("logo.svg", "image/svg+xml;charset=utf-8"), null);
  assert.equal(classifyFile("page.html", "image/png, text/html"), null);
  assert.deepEqual(classifyFile("photo.png", "image/png, text/html"), { kind: "photo", contentType: "image/png" }, "the browser text is never stored");
  assert.deepEqual(classifyFile("clip.mp4", "video/mp4,text/html"), { kind: "video", contentType: "video/mp4" });
  assert.equal(classifyFile("contract.pdf", "application/pdf"), null);
  assert.equal(isAllowedType("text/html"), false);
  assert.equal(safeFileName("../../etc/passwd"), "etc-passwd");
  assert.ok(MAX_FILE_BYTES <= 2 ** 31 - 1, "sizes fit the database column");

  assert.ok(localPathFor("content/test/cc1/a1/clip.mp4"));
  for (const bad of ["../secret", "content/../../x", "content//x", "/etc/passwd", "content/./x", "c:\\windows"]) assert.equal(localPathFor(bad), null, bad);

  // A signed upload address only works for its own method, key, size and type, and not after it expires (15 minutes).
  const upload = await presignUpload("content/test/cc1/a1/clip.mp4", "video/mp4", 1234);
  const url = new URL(upload.url, "http://portal.test");
  const key = decodeURIComponent(url.pathname.replace("/api/content-store/", ""));
  assert.equal(upload.headers["Content-Type"], "video/mp4");
  assert.ok(verifyLocalGrant(key, url.searchParams, "PUT"));
  assert.equal(verifyLocalGrant(key, url.searchParams, "GET"), null, "an upload address cannot be used to read");
  assert.equal(verifyLocalGrant("content/test/cc1/a1/other.mp4", url.searchParams, "PUT"), null, "the key is signed");
  const bigger = new URLSearchParams(url.searchParams);
  bigger.set("size", "999999999");
  assert.equal(verifyLocalGrant(key, bigger, "PUT"), null, "the size is signed");
  assert.equal(verifyLocalGrant(key, url.searchParams, "PUT", Date.now() + 20 * 60 * 1000), null, "it expires");
  const view = new URL(await presignView(key, "video/mp4", "Clip.mp4"), "http://portal.test");
  assert.equal(view.searchParams.get("dl"), "clip.mp4");
  assert.ok(verifyLocalGrant(key, view.searchParams, "GET"));
  // A stored type outside the list (only old rows could have one) is only ever offered as a download.
  const odd = new URL(await presignView(key, "text/html"), "http://portal.test");
  assert.equal(odd.searchParams.get("type"), "application/octet-stream");
  assert.ok(odd.searchParams.get("dl"));

  // The local store serves files as files: no sniffing, a sandbox, and an arrived file is never replaced.
  const route = await import("@/app/api/content-store/[...key]/route");
  const key2 = `content/test/route-${Date.now()}/a1/clip.mp4`;
  const put = await presignUpload(key2, "video/mp4", 4);
  const target = (address: string) => new URL(address, "http://portal.test").toString();
  const params = { params: Promise.resolve({ key: key2.split("/") }) };
  try {
    assert.equal((await route.PUT(new Request(target(put.url), { method: "PUT", headers: { "content-type": "text/html" }, body: "abcd" }), params)).status, 400, "the signed type must be sent");
    assert.equal((await route.PUT(new Request(target(put.url), { method: "PUT", headers: { "content-type": "video/mp4" }, body: "abcdefgh" }), params)).status, 400, "no more bytes than declared");
    assert.equal((await route.PUT(new Request(target(put.url), { method: "PUT", headers: { "content-type": "video/mp4" }, body: "abcd" }), params)).status, 200);
    assert.equal((await route.PUT(new Request(target(put.url), { method: "PUT", headers: { "content-type": "video/mp4" }, body: "wxyz" }), params)).status, 409, "a reused address cannot swap the bytes");
    const shown = await route.GET(new Request(target(await presignView(key2, "video/mp4"))), params);
    assert.equal(shown.status, 200);
    assert.equal(await shown.text(), "abcd");
    assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
    assert.match(shown.headers.get("content-security-policy") ?? "", /sandbox/);
    const part = await route.GET(new Request(target(await presignView(key2, "video/mp4")), { headers: { range: "bytes=1-2" } }), params);
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "bc");
  } finally {
    await rm(localPathFor(key2)!.replace(/[\\/]a1[\\/]clip\.mp4$/, ""), { recursive: true, force: true });
  }
});

test("a creator's upload link takes their files, checks what arrived, and hands the review to a person", async () => {
  const { ensureUploadUrl, startUpload, signUpload, finishUpload, loadUploadTarget, settleStaleUploads, samePostKey, UPLOAD_LINK_DAYS, UPLOAD_LINK_INACTIVE, CREATOR_LIMITS } = await import("@/lib/content-upload");
  const { localPathFor } = await import("@/lib/content-storage");
  const { refreshNextAction } = await import("@/lib/automation");
  const { campaign } = await makeUserAndCampaign("uploads", ["home decor"]);
  const creator = await makeCreator(campaign.id, "uploads_creator", { status: "content_expected" });

  // The link is made once and reused while valid; it lasts 60 days.
  const url = await ensureUploadUrl(creator.id);
  assert.match(url, /^http:\/\/portal\.test\/upload\/[A-Za-z0-9_-]{32}$/);
  assert.equal(await ensureUploadUrl(creator.id), url);
  const token = url.split("/upload/")[1];
  const link = await readCreator(creator.id);
  assert.ok(Math.abs(link.uploadExpiresAt!.getTime() - Date.now() - UPLOAD_LINK_DAYS * DAY_MS) < 60_000);
  assert.equal(await loadUploadTarget("x".repeat(32)), null, "an unknown token finds nobody");

  const base = { usage: "paid", postUrl: "https://www.instagram.com/reel/abc123/?igsh=xyz", postedOn: "2026-10-28", note: "Shot in natural light" };
  const video = { name: "Tablescape Reel.MOV", type: "", size: 2048 };
  const photo = { name: "flatlay.jpg", type: "image/jpeg", size: 512 };

  // Nothing from the browser is taken on trust.
  assert.equal((await startUpload(token, { ...base, files: [] })).ok, false);
  assert.equal((await startUpload(token, { ...base, files: Array.from({ length: 21 }, () => photo) })).ok, false, "at most 20 files at a time");
  assert.match((await startUpload(token, { ...base, files: [{ name: "notes.pdf", type: "application/pdf", size: 10 }] }) as { error: string }).error, /not a video or photo/);
  assert.match((await startUpload(token, { ...base, files: [{ name: "x.svg", type: "image/svg+xml;charset=utf-8", size: 10 }] }) as { error: string }).error, /not a video or photo/);
  assert.match((await startUpload(token, { ...base, files: [{ ...video, size: 3_000_000_000 }] }) as { error: string }).error, /larger than 2 GB/);
  assert.match((await startUpload(token, { ...base, postUrl: "javascript:alert(1)", files: [video] }) as { error: string }).error, /post link/);
  assert.equal(await db.contentAsset.count({ where: { campaignCreatorId: creator.id } }), 0, "refused requests create nothing");
  // Since 23 Nov 2026 the link no longer asks how the content may be used (it is agreed with the creator), so leaving it out is accepted.
  // A second creator, so this test's own file counts stay as they were.
  const quiet = await makeCreator(campaign.id, "uploads_no_usage", { status: "content_expected" });
  const quietToken = (await ensureUploadUrl(quiet.id)).split("/upload/")[1];
  const noUsage = await startUpload(quietToken, { ...base, usage: "", files: [video] });
  assert.equal(noUsage.ok, true, "an upload without a usage answer is accepted");
  if (noUsage.ok) assert.equal((await db.contentAsset.findUniqueOrThrow({ where: { id: noUsage.assetIds[0] } })).usageRights, null);

  // The team recorded the post already, copied without the tracking bits: the creator's link must not add it again.
  await db.post.create({ data: { campaignCreatorId: creator.id, socialProfileId: (await db.socialProfile.findFirstOrThrow({ where: { influencerId: creator.influencerId } })).id, url: "https://instagram.com/reel/abc123" } });
  assert.equal(samePostKey(base.postUrl), samePostKey("https://instagram.com/reel/abc123"));
  assert.notEqual(samePostKey("https://www.youtube.com/watch?v=one"), samePostKey("https://www.youtube.com/watch?v=two"));
  // Instagram shows one post under several addresses: all of them are the same post (24 Nov 2026).
  for (const form of ["https://www.instagram.com/p/abc123/", "https://www.instagram.com/reels/abc123/?igsh=x", "https://www.instagram.com/tv/abc123", "https://www.instagram.com/some.creator/reel/abc123/"]) {
    assert.equal(samePostKey(form), samePostKey("https://instagram.com/reel/abc123"), form);
  }
  assert.notEqual(samePostKey("https://www.instagram.com/p/abc123/"), samePostKey("https://www.instagram.com/p/abc124/"));
  // A share link carries a share token, not the post's code, and a sound page is not a post: neither is read as one.
  assert.notEqual(samePostKey("https://www.instagram.com/share/reel/abc123/"), samePostKey("https://www.instagram.com/p/abc123/"));
  assert.notEqual(samePostKey("https://www.instagram.com/reels/audio/111/"), samePostKey("https://www.instagram.com/reels/audio/222/"));
  // The team's own "log a post" checks the same way before writing.
  const journeySource = readFileSync("src/actions/journey.ts", "utf8");
  assert.ok(journeySource.indexOf("findRecordedPost(tx, url.toString())") > 0 && journeySource.indexOf("findRecordedPost(tx, url.toString())") < journeySource.indexOf("await tx.post.create("), "log a post looks for the same post first");

  const started = await startUpload(token, { ...base, files: [video, photo] });
  assert.ok(started.ok);
  const assets = await db.contentAsset.findMany({ where: { campaignCreatorId: creator.id }, orderBy: { fileName: "asc" } });
  assert.deepEqual(assets.map((asset) => [asset.fileName, asset.kind, asset.status, asset.usageRights, asset.contentType]), [
    ["Tablescape Reel.MOV", "video", "uploading", "paid", "video/quicktime"],
    ["flatlay.jpg", "photo", "uploading", "paid", "image/jpeg"],
  ]);
  assert.ok(assets.every((asset) => asset.storageKey.startsWith(`content/test/${creator.id}/`)), "stored under the brand and the creator");
  // Each file's address comes on its own, just before it goes up, and only for this creator's waiting files.
  const signed = await signUpload(token, started.assetIds[0]);
  assert.ok(signed.ok && signed.headers["Content-Type"] === "video/quicktime");
  assert.equal((await signUpload(token, "someone-elses-file")).ok, false);

  // Until the bytes are really there, nothing counts as received.
  assert.deepEqual(await finishUpload(token, started.assetIds), { ok: false, error: "We could not find your files. Please try sending them again." });

  // The video lands at the declared size; the photo arrives cut short, so it does not count.
  const byName = Object.fromEntries(assets.map((asset) => [asset.fileName, asset]));
  const written: string[] = [];
  const place = async (storageKey: string, bytes: number) => {
    const file = localPathFor(storageKey)!;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(bytes));
    written.push(file);
  };
  await place(byName["Tablescape Reel.MOV"].storageKey, 2048);
  await place(byName["flatlay.jpg"].storageKey, 100);
  try {
    assert.deepEqual(await finishUpload(token, [byName["Tablescape Reel.MOV"].id]), { ok: true, received: 1, missing: 0 });
    // Reporting the same file again changes nothing.
    assert.deepEqual(await finishUpload(token, [byName["Tablescape Reel.MOV"].id]), { ok: false, error: "We could not find your files. Please try sending them again." });
    assert.deepEqual(await finishUpload(token, [byName["flatlay.jpg"].id]), { ok: false, error: "We could not find your files. Please try sending them again." });
    const after = await db.contentAsset.findMany({ where: { campaignCreatorId: creator.id }, orderBy: { fileName: "asc" } });
    assert.deepEqual(after.map((asset) => asset.status), ["received", "uploading"]);

    // The content came in: Posts to check, a person is asked to look, the move is logged, and the post is not recorded twice.
    const moved = await readCreator(creator.id);
    assert.equal(moved.status, "content_received", "files arriving means content received; a post is only recorded when there is one");
    assert.equal(moved.nextAction, "Review the creator's files");
    assert.equal(await db.post.count({ where: { campaignCreatorId: creator.id } }), 1);
    assert.equal(await db.activity.count({ where: { campaignCreatorId: creator.id, kind: "status_change" } }), 1);
    const logged = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: creator.id, kind: "content_received" } });
    assert.match(logged.body, /sent 1 video through their upload link \(usage: our posts and paid ads\), with the post link/);
    assert.equal(await db.contentAsset.count({ where: { campaignCreatorId: creator.id, status: "approved" } }), 0, "nothing is approved by itself");

    // A creator cannot pile up unfinished uploads behind one link.
    const many = await startUpload(token, { ...base, files: Array.from({ length: CREATOR_LIMITS.pending }, () => photo) });
    assert.match((many as { error: string }).error ?? "", /still on their way/);

    // Asking for changes puts "tell the creator" on the list until someone writes to them.
    await db.contentAsset.updateMany({ where: { campaignCreatorId: creator.id, status: "received" }, data: { status: "changes_requested", reviewedAt: new Date(), reviewNote: "Brighter, please" } });
    await refreshNextAction(creator.id);
    assert.equal((await readCreator(creator.id)).nextAction, "Tell the creator what to change");
    await db.campaignCreator.update({ where: { id: creator.id }, data: { lastContactedAt: new Date(Date.now() + 1000) } });
    await refreshNextAction(creator.id);
    assert.equal((await readCreator(creator.id)).nextAction, "Check the post and mark completed");

    // The daily tidy-up: a file that arrived in full but was never reported is received after all; a missing one is archived.
    await db.campaignCreator.update({ where: { id: creator.id }, data: { status: "completed" } });
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await db.contentAsset.update({ where: { id: byName["flatlay.jpg"].id }, data: { createdAt: old } });
    await place(byName["flatlay.jpg"].storageKey, 512);
    const lost = await db.contentAsset.create({ data: { campaignCreatorId: creator.id, kind: "photo", fileName: "lost.jpg", contentType: "image/jpeg", sizeBytes: 10, storageKey: `content/test/${creator.id}/lost/lost.jpg`, usageRights: "paid", createdAt: old } });
    assert.deepEqual(await settleStaleUploads(), { received: 1, archived: 1 });
    assert.equal((await db.contentAsset.findUniqueOrThrow({ where: { id: byName["flatlay.jpg"].id } })).status, "received");
    assert.equal((await db.contentAsset.findUniqueOrThrow({ where: { id: lost.id } })).archived, true);
    // New files reopen a completed collaboration, so they never sit unseen.
    const reopened = await readCreator(creator.id);
    assert.equal(reopened.status, "content_received");
    assert.equal(reopened.nextAction, "Review the creator's files");

    // An expired link, or a creator closed out, is refused everywhere.
    await db.campaignCreator.update({ where: { id: creator.id }, data: { uploadExpiresAt: new Date(Date.now() - 1000) } });
    assert.deepEqual(await startUpload(token, { ...base, files: [photo] }), { ok: false, error: UPLOAD_LINK_INACTIVE });
    assert.deepEqual(await signUpload(token, started.assetIds[1]), { ok: false, error: UPLOAD_LINK_INACTIVE });
    assert.deepEqual(await finishUpload(token, []), { ok: false, error: UPLOAD_LINK_INACTIVE });
    const renewed = await ensureUploadUrl(creator.id);
    assert.notEqual(renewed, url, "an expired link is replaced by a new one");
    await db.campaignCreator.update({ where: { id: creator.id }, data: { status: "blacklisted" } });
    assert.equal(await loadUploadTarget(renewed.split("/upload/")[1]), null);
  } finally {
    for (const file of written) await rm(path.dirname(file), { recursive: true, force: true });
  }
});

test("Amazon's files are read by column name, however Amazon spells and formats them", async () => {
  const { headerKey, parseCount, parseMoney, parseDay, readAttributionReport, readBusinessReport, parseAttributionUrl, suggestedAdGroupName, adGroupKey, codeInAdGroup, compactGrid } = await import("@/lib/amazon-reports");

  assert.equal(headerKey("﻿(Child) ASIN"), "child asin");
  assert.equal(headerKey("Sessions – Total"), "sessions total");
  assert.equal(headerKey("Click-throughs"), "click throughs");
  assert.equal(parseCount("1,017"), 1017);
  assert.equal(parseCount("--"), null);
  assert.equal(parseMoney("$1,017.50"), 1017.5);
  assert.equal(parseMoney("Can$3.10"), 3.1);
  assert.equal(parseMoney("N/A"), null);
  for (const text of ["2026-10-28", "10/28/2026", "10/28/26", "Oct 28, 2026", "20261028"]) assert.equal(parseDay(text)?.toISOString().slice(0, 10), "2026-10-28", text);
  assert.equal(parseDay("02/30/2026"), null, "not a real day");

  // A daily Attribution report with a title line above the table and a totals row at the bottom.
  const attribution = readAttributionReport([
    ["Amazon Attribution campaign report"],
    ["Date", "Campaign", "Ad group", "Publisher", "Click-throughs", "Detail page views", "Add to carts", "Purchases", "Units sold", "Product sales"],
    ["10/27/2026", "CPC Creators Q4", "IG_@emma_k3v9x2", "Instagram", "12", "9", "3", "2", "2", "$58.00"],
    ["10/28/2026", "CPC Creators Q4", "IG_@emma_k3v9x2", "Instagram", "1,004", "700", "80", "40", "41", "$1,189.59"],
    ["", "Total", "", "", "1,016", "", "", "42", "", "$1,247.59"],
  ]);
  assert.ok(attribution.ok && attribution.daily);
  if (attribution.ok) {
    assert.equal(attribution.rows.length, 2, "the totals row is not a creator");
    assert.deepEqual([attribution.rows[1].clicks, attribution.rows[1].purchases, attribution.rows[1].productSales], [1004, 40, 1189.59]);
  }
  assert.equal(readAttributionReport([["Date", "Campaign", "Clicks"], ["10/28/2026", "x", "4"]]).ok, false, "no ad group column");
  const summary = readAttributionReport([["Ad group", "Purchases", "Total product sales"], ["TT_@nora_abc123", "3", "90"]]);
  assert.ok(summary.ok && !summary.daily, "a summary file has no dates");

  // The Business Report: renamed columns, money with symbols, one ASIN on two SKU rows.
  const business = readBusinessReport([
    ["(Parent) ASIN", "(Child) ASIN", "Title", "SKU", "Sessions – Total", "Page Views – Total", "Units Ordered", "Units Ordered – B2B", "Ordered Product Sales", "Total Order Items"],
    ["B0PARENT01", "B0TABLE001", "Tablecloth, Marigold", "CPC-TC-01", "1,200", "1,900", "30", "1", "$1,020.00", "29"],
    ["B0PARENT01", "B0TABLE001", "Tablecloth, Marigold", "CPC-TC-01-FBM", "1,200", "1,900", "2", "0", "$68.00", "2"],
    ["", "not-an-asin", "", "", "", "", "5", "", "$1", ""],
  ]);
  assert.ok(business.ok);
  if (business.ok) {
    assert.equal(business.rows.length, 1);
    assert.deepEqual([business.rows[0].unitsOrdered, business.rows[0].orderedProductSales, business.rows[0].sessions], [32, 1088, 1200], "units and sales add up, traffic does not");
  }
  assert.equal(readBusinessReport([["ASIN", "Sessions"], ["B0TABLE001", "3"]]).ok, false, "Units Ordered is required");
  // B2B units and order items add up across one ASIN's SKU rows too.
  const twoSkus = readBusinessReport([["(Child) ASIN", "Units Ordered", "Units Ordered - B2B", "Total Order Items"], ["B0TABLE001", "3", "1", "3"], ["B0TABLE001", "2", "", "2"]]);
  assert.ok(twoSkus.ok && twoSkus.rows[0].unitsOrderedB2B === 1 && twoSkus.rows[0].totalOrderItems === 5);

  // Where Amazon puts a "Total" column (which can include brand halo sales) before the plain one, the plain one wins.
  const both = readAttributionReport([["Ad group", "Total purchases", "Purchases", "Total product sales", "Product sales"], ["IG_@emma_k3v9x2", "9", "4", "$300", "$120"]]);
  assert.ok(both.ok && both.rows[0].purchases === 4 && both.rows[0].productSales === 120);

  // Before upload the browser keeps only the header on and the columns the readers use.
  const wide = [["Report title"], ["Date", "Notes", "Ad group", "Secret column", "Clicks"], ["10/28/2026", "x", "IG_@emma_k3v9x2", "y", "5"]];
  assert.deepEqual(compactGrid(wide, "attribution"), [["Ad group", "Date", "Clicks"], ["IG_@emma_k3v9x2", "10/28/2026", "5"]]);
  const compacted = readAttributionReport(compactGrid(wide, "attribution"));
  assert.ok(compacted.ok && compacted.rows[0].clicks === 5 && compacted.daily, "the compacted file reads the same");

  // Tracking links: the real tag only.
  const link = parseAttributionUrl("https://www.amazon.com/dp/B0TABLE001?maas=maas_adg_api_123_static_9_99&ref_=aa_maas&tag=maas");
  assert.ok(link.ok && link.link.asin === "B0TABLE001" && link.link.maas === "maas_adg_api_123_static_9_99");
  assert.match((parseAttributionUrl("https://amzn.to/3xyz") as { error: string }).error, /Short links/);
  assert.match((parseAttributionUrl("https://www.amazon.com/dp/B0TABLE001") as { error: string }).error, /no Amazon Attribution tag/);
  assert.match((parseAttributionUrl("https://www.amazon.com/s?k=tablecloth&maas=abc&ref_=aa_maas") as { error: string }).error, /Search-result/);
  assert.equal(parseAttributionUrl("https://www.amazon.com/stores/page/ABC?maas=m1&tag=maas").ok, true, "a Store page works");
  assert.equal(suggestedAdGroupName("instagram", "emma", "cmabcdefk3v9x2"), "IG_@emma_k3v9x2");
  assert.equal(adGroupKey("IG_@Emma_k3v9x2"), adGroupKey("ig @emma k3v9x2"));
  assert.equal(codeInAdGroup("IG_@emma_k3v9x2"), "k3v9x2");
  assert.equal(codeInAdGroup("Nora reel"), null);
});

test("Attribution imports find each creator by their ad group, never count a day twice, and list what they could not place", async () => {
  const { importAttribution } = await import("@/lib/amazon-import");
  const { attributionTotals, attributionByInfluencer, conversionRate, shareInside } = await import("@/lib/amazon-stats");
  const { creatorCode } = await import("@/lib/amazon-reports");
  const { user, campaign } = await makeUserAndCampaign("attribution", ["home decor"]);
  const emma = await makeCreator(campaign.id, "aa_emma", { status: "content_posted" });
  const nora = await makeCreator(campaign.id, "aa_nora", { status: "content_posted" });
  await db.attributionLink.create({ data: { campaignCreatorId: emma.id, url: "https://www.amazon.com/dp/B0TABLE001?maas=m_emma&ref_=aa_maas", maas: "m_emma", asin: "B0TABLE001", adGroupName: "IG_@aa_emma_x1", addedById: user.id } });
  await db.attributionLink.create({ data: { campaignCreatorId: nora.id, url: "https://www.amazon.com/dp/B0TABLE002?maas=m_nora&ref_=aa_maas", maas: "m_nora", asin: "B0TABLE002", adGroupName: "Nora reel", addedById: user.id } });
  const brandId = "test" as never;
  const header = ["Date", "Campaign", "Ad group", "Clicks", "Purchases", "Units sold", "Product sales"];

  const first = await importAttribution({
    brandId,
    userId: user.id,
    fileName: "october.xlsx",
    grid: [
      header,
      ["2026-10-01", "Q4", "ig @AA_EMMA x1", "100", "5", "5", "$150.00"], // the saved name, typed differently
      ["2026-10-01", "Q4", "IG_@aa_emma_x1", "20", "1", "1", "$30.00"], // the same day again (another publisher): adds up
      ["2026-10-02", "Q4", `TT_@aa_nora_${creatorCode(nora.id)}`, "40", "2", "2", "$60.00"], // not the saved name, but it ends in Nora's creator code
      ["2026-10-02", "Q4", "TT_@aa_nora_new", "3", "0", "0", "$0.00"], // a handle alone is never enough: nothing is guessed
      ["2026-10-02", "Q4", "Someone else", "7", "0", "0", "$0.00"],
    ],
  });
  assert.ok(first.ok);
  if (!first.ok) return;
  assert.deepEqual([first.rows, first.matchedRows, first.creators, first.from, first.to], [5, 3, 2, "2026-10-01", "2026-10-02"]);
  assert.deepEqual(first.unmatched, [{ adGroup: "Someone else", campaign: "Q4", clicks: 7, purchases: 0 }, { adGroup: "TT_@aa_nora_new", campaign: "Q4", clicks: 3, purchases: 0 }]);
  const creators = { campaignId: campaign.id };
  assert.deepEqual(await attributionTotals(creators), { clicks: 160, detailPageViews: 0, addToCarts: 0, purchases: 8, unitsSold: 8, productSales: 240, brandReferralBonus: null });

  // The same days imported again (say, a corrected file) replace what was there instead of adding to it.
  const again = await importAttribution({ brandId, userId: user.id, fileName: "october-v2.xlsx", grid: [header, ["2026-10-01", "Q4", "IG_@aa_emma_x1", "130", "7", "7", "$210.00"]] });
  assert.ok(again.ok);
  const byPerson = await attributionByInfluencer(creators);
  assert.equal(byPerson.get(emma.influencerId)?.purchases, 7, "Emma's 1 October was replaced, not added to");
  assert.equal(byPerson.get(nora.influencerId)?.purchases, 2, "Nora's 2 October was outside the new file and stays");
  assert.equal(conversionRate({ clicks: 130, purchases: 7 }), 5.4);
  assert.equal(conversionRate({ clicks: 9, purchases: 3 }), null, "too few clicks to read");

  // A period counts a day only when the whole day lies inside it.
  assert.equal((await attributionTotals(creators, { from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T00:00:00Z") })).purchases, 2);

  // A removed link keeps counting for the days it covered.
  await db.attributionLink.update({ where: { maas: "m_nora" }, data: { archived: true } });
  assert.equal((await attributionByInfluencer(creators)).get(nora.influencerId)?.purchases, 2);
  await db.attributionLink.update({ where: { maas: "m_nora" }, data: { archived: false } });

  // A summary file has no dates of its own, so the person must say which days it covers.
  const summaryGrid = [["Ad group", "Purchases", "Product sales"], ["Nora reel", "4", "$120"]];
  assert.deepEqual(await importAttribution({ brandId, userId: user.id, fileName: "summary.csv", grid: summaryGrid }), { ok: false, error: `This file has no dates in it (no Date column), so they need typing in. Choose "Campaigns, or one campaign's ad groups" above and type the first and last day that were picked in Amazon.` });
  const dated = await importAttribution({ brandId, userId: user.id, fileName: "summary.csv", grid: summaryGrid, from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T00:00:00Z") });
  assert.ok(dated.ok && dated.matchedRows === 1);
  assert.equal(await db.reportImport.count({ where: { brandId: "test", kind: "attribution" } }), 3);
  assert.equal(await db.activity.count({ where: { kind: "csv_import", body: { contains: "Amazon Attribution report" } } }), 3);

  // The summary is spread over its 30 days: half of September holds half of it.
  assert.equal(shareInside({ periodStart: new Date("2026-09-01T00:00:00Z"), periodEnd: new Date("2026-09-30T00:00:00Z") }, new Date("2026-09-01T00:00:00Z"), new Date("2026-09-16T00:00:00Z")), 0.5);
  assert.equal((await attributionByInfluencer(creators, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-16T00:00:00Z") })).get(nora.influencerId)?.purchases, 2);
  // A daily file inside that summary cuts it in two: the summary keeps the days outside the file with their share
  // (as the pages spread it), the file's day replaces its own, so no day counts twice and none is dropped.
  const inside = await importAttribution({ brandId, userId: user.id, fileName: "mid-september.csv", grid: [header, ["2026-09-15", "Q4", "Nora reel", "10", "1", "1", "$30.00"]] });
  assert.ok(inside.ok && inside.trimmed === 1 && inside.matchedRows === 1);
  const september = { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-10-01T00:00:00Z") };
  const noraSeptember = (await attributionByInfluencer(creators, september)).get(nora.influencerId);
  // 4 orders and $120 over 30 days: 14 days before (2 orders, $56), 15 days after (2 orders, $60), plus the day itself (1, $30).
  assert.deepEqual([noraSeptember?.purchases, noraSeptember?.productSales], [5, 146]);
  const noraRows = await db.attributionStat.findMany({ where: { link: { adGroupName: "Nora reel" }, periodEnd: { lt: new Date("2026-10-01T00:00:00Z") } }, orderBy: { periodStart: "asc" }, select: { periodStart: true, periodEnd: true } });
  assert.deepEqual(noraRows.map((row) => [row.periodStart.toISOString().slice(0, 10), row.periodEnd.toISOString().slice(0, 10)]), [["2026-09-01", "2026-09-14"], ["2026-09-15", "2026-09-15"], ["2026-09-16", "2026-09-30"]]);

  // Two links sharing a name name nobody; their rows are listed, never merged.
  const third = await makeCreator(campaign.id, "aa_third", { status: "content_posted" });
  await db.attributionLink.create({ data: { campaignCreatorId: third.id, url: "https://www.amazon.com/dp/B0TABLE003?maas=m_third&ref_=aa_maas", maas: "m_third", adGroupName: "Shared name", addedById: user.id } });
  await db.attributionLink.create({ data: { campaignCreatorId: emma.id, url: "https://www.amazon.com/dp/B0TABLE004?maas=m_emma2&ref_=aa_maas", maas: "m_emma2", adGroupName: "shared  NAME", addedById: user.id } });
  const shared = await importAttribution({ brandId, userId: user.id, fileName: "shared.csv", grid: [header, ["2026-11-01", "Q4", "Shared name", "5", "1", "1", "$30.00"]] });
  assert.ok(shared.ok && shared.matchedRows === 0 && shared.unmatched[0].adGroup === "Shared name");

  // A file that is the other brand's (picked under the wrong brand) is refused, not spread over look-alike names.
  const elsewhere = await db.campaign.create({ data: { name: "elsewhere", brandId: "ridhi", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const rows: string[][] = [header];
  for (const name of ["r_one", "r_two", "r_three"]) {
    const other = await makeCreator(elsewhere.id, name);
    await db.attributionLink.create({ data: { campaignCreatorId: other.id, url: `https://www.amazon.com/dp/B0TABLE005?maas=m_${name}&ref_=aa_maas`, maas: `m_${name}`, adGroupName: `IG_@${name}_${creatorCode(other.id)}`, addedById: user.id } });
    rows.push(["2026-11-02", "Ridhi Q4", `IG_@${name}_${creatorCode(other.id)}`, "9", "1", "1", "$40.00"]);
  }
  assert.match((await importAttribution({ brandId, userId: user.id, fileName: "ridhi.csv", grid: rows }) as { error: string }).error, /belong to Ridhi Block Print/);
});

// Synthetic copies of the three Amazon Attribution downloads the Amazon team sent (Campaigns tab, one campaign's Ad groups
// tab, one campaign's Products tab): the same headers and quirks, invented names and figures.
const CAMPAIGNS_FILE = [
  ["﻿Campaigns", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"],
  ["Marisol Vance- Ruffle Tablecloth", "1,204", "2,310", "41", "6", "$1,046.50", "$104.65"],
  ["lv_Zq8NoTrEaL1d", "", "", "", "", "", ""], // no data for this campaign: skipped, not zero
  ["wyrd_0a1b2c3d4e5f607_5", "480", "900", "20", "3", "$210.00", "$21.00"],
  ["marisol vance- ruffle tablecloth  ", "100", "200", "4", "1", "$53.50", "$5.35"], // the same name again, other case and spaces: added up
  ["Quiet Creator- Napkins", "0", "0", "0", "0", "$0.00", "$0.00"], // zero is a figure, kept
  ["Holiday Sale", "9,321", "18,402", "312", "27", "$2,418.37", "$241.84"],
];
const AD_GROUPS_FILE = [
  ["﻿Ad group", "Channel", "Publisher", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"],
  ["wyrd_aaaa1111bbbb222_5", "Display", "Display - Other", "37", "51", "3", "1", "$64.00", "$6.40"],
  ["wyrd_cccc3333dddd444_5", "", "", "", "", "", "", "", ""],
  ["wyrd_eeee5555ffff666_5", "Display", "Display - Other", "0", "0", "0", "0", "$0.00", "$0.00"],
];
const PRODUCTS_FILE = [
  ["﻿Product", "SKU/ASIN", "Total DPV", "Total ATC", "Total purchases", "Total product sales"],
  ["Invented Tablecloth 60x90 Inch | Long Title, With Commas, Boho", "B0TESTAAA1", "1,020", "30", "4", "$600.00"],
  ["Invented Napkins", "b0testaaa2", "20", "2", "3", "$500.00"],
  ["Invented Runner", "B0TESTAAA3", "", "", "", ""],
  ["Invented Tablecloth, second row", "B0TESTAAA1", "5", "0", "0", "$0.00"],
];

test("Amazon Attribution: the Campaigns, Ad groups and Products downloads are read with their quirks", async () => {
  const { readAttributionReport, readAttributionProducts, compactGrid } = await import("@/lib/amazon-reports");
  const { toolHint, namePrefix, suggestCreators, matchByTotals } = await import("@/lib/attribution-match");

  // The Campaigns tab: no date and no ad group column, so each row's name is the campaign.
  const campaigns = readAttributionReport(CAMPAIGNS_FILE);
  assert.ok(campaigns.ok);
  if (!campaigns.ok) return;
  assert.deepEqual([campaigns.level, campaigns.daily, campaigns.rows.length, campaigns.noData, campaigns.merged], ["campaign", false, 4, 1, 1]);
  const marisol = campaigns.rows.find((row) => row.name === "Marisol Vance- Ruffle Tablecloth")!;
  assert.deepEqual([marisol.clicks, marisol.detailPageViews, marisol.addToCarts, marisol.purchases, marisol.productSales, marisol.brandReferralBonus], [1304, 2510, 45, 7, 1100, 110], "the two spellings add up");
  const sale = campaigns.rows.find((row) => row.name === "Holiday Sale")!;
  assert.deepEqual([sale.clicks, sale.detailPageViews, sale.productSales], [9321, 18402, 2418.37], "commas and $ are read");
  assert.equal(campaigns.rows.find((row) => row.name === "Quiet Creator- Napkins")?.purchases, 0, "a zero row is kept");
  assert.ok(!campaigns.rows.some((row) => row.name.startsWith("lv_")), "a row with every figure empty is no data, not zero");
  const compacted = readAttributionReport(compactGrid(CAMPAIGNS_FILE, "attribution"));
  assert.ok(compacted.ok && compacted.level === "campaign" && compacted.rows.length === 4, "the browser's compacted copy reads the same");

  // One campaign's Ad groups tab: the empty ad group row is skipped the same way.
  const adGroups = readAttributionReport(AD_GROUPS_FILE);
  assert.ok(adGroups.ok && adGroups.level === "adGroup" && !adGroups.daily && adGroups.rows.length === 2 && adGroups.noData === 1);
  // A file that is all "no data" says so rather than importing nothing.
  assert.match((readAttributionReport([AD_GROUPS_FILE[0], AD_GROUPS_FILE[2]]) as { error: string }).error, /no data/);

  // One campaign's Products tab: per ASIN, the same ASIN on two rows adds up, an empty row is skipped.
  const products = readAttributionProducts(PRODUCTS_FILE);
  assert.ok(products.ok);
  if (!products.ok) return;
  assert.deepEqual(products.rows.map((row) => [row.asin, row.purchases, row.productSales]), [["B0TESTAAA1", 4, 600], ["B0TESTAAA2", 3, 500]]);
  assert.deepEqual([products.noData, products.merged, products.totals], [1, 1, { detailPageViews: 1045, addToCarts: 32, purchases: 7, productSales: 1100 }]);
  assert.ok(readAttributionProducts(compactGrid(PRODUCTS_FILE, "attributionProducts")).ok);
  // Uploaded under the wrong choice, a Products file says where it belongs.
  assert.match((readAttributionReport(PRODUCTS_FILE) as { error: string }).error, /Products in one campaign/);

  // The Products file's totals equal exactly one campaign row: that one is suggested; a tie or nothing sold suggests none.
  const options = [
    { name: "Marisol Vance- Ruffle Tablecloth", purchases: 7, productSales: 1100 },
    { name: "Holiday Sale", purchases: 27, productSales: 2418.37 },
    { name: "Saved link only", purchases: null, productSales: null },
  ];
  assert.equal(matchByTotals(options, products.totals), "Marisol Vance- Ruffle Tablecloth");
  assert.equal(matchByTotals([...options, { name: "Twin", purchases: 7, productSales: 1100.0 }], products.totals), null, "two equal totals: no suggestion");
  assert.equal(matchByTotals([{ name: "Off by a cent", purchases: 7, productSales: 1099.99 }], products.totals), null);
  assert.equal(matchByTotals([{ name: "Empty", purchases: 0, productSales: 0 }], { purchases: 0, productSales: 0 }), null);

  // Names made by other creator tools get a plain hint; the part before "-" suggests a creator, never links one.
  assert.match(toolHint("wyrd_0a1b2c3d4e5f607_5") ?? "", /^Made by another creator tool \(Wayward\): link it to the creator if you know who it is$/);
  assert.match(toolHint(" LV_Zq8NoTrEaL1d") ?? "", /^Made by another creator tool: link it/);
  assert.equal(toolHint("Holiday Sale"), null);
  assert.equal(namePrefix("Marisol Vance- Ruffle Tablecloth"), "Marisol Vance");
  assert.equal(namePrefix("Holiday Sale"), null);
  const people = [
    { campaignCreatorId: "c1", influencerId: "i1", name: "Marisol Vance", handle: "marisol.v", campaign: "Q4" },
    { campaignCreatorId: "c2", influencerId: "i2", name: "Marisol Okafor", handle: null, campaign: "Q4" },
    { campaignCreatorId: "c3", influencerId: "i3", name: "Tamsin Reed", handle: null, campaign: "Q4" },
  ];
  assert.deepEqual(suggestCreators("Marisol Vance- Ruffle Tablecloth", people).map((row) => row.campaignCreatorId), ["c1"]);
  assert.deepEqual(suggestCreators("Marisol- Napkins", people), [], "a first name two people share suggests nobody");
  assert.deepEqual(suggestCreators("tamsin- Napkins", people).map((row) => row.campaignCreatorId), ["c3"]);
  assert.deepEqual(suggestCreators("Banner promo", people), []);
});

test("Amazon Attribution: campaign names find creators, names marked Not a creator stay apart, a name linked later brings its figures", async () => {
  const { importAttribution, importAttributionProducts, reattachName } = await import("@/lib/amazon-import");
  const { adGroupKey, creatorCode } = await import("@/lib/amazon-reports");
  const { attributionTotals, attributionByInfluencer, amazonBrandReport } = await import("@/lib/amazon-stats");
  const { brandNames, otherCampaigns, productFileOptions } = await import("@/lib/attribution-names");
  const { resolvePeriod, bucketRanges } = await import("@/lib/report-period");
  const { user, campaign } = await makeUserAndCampaign("attribution-campaigns", ["home decor"]);
  const brandId = "test" as never;
  const creators = { campaignId: campaign.id };
  const marisol = await makeCreator(campaign.id, "aa_marisol", { status: "content_posted" });
  const quiet = await makeCreator(campaign.id, "aa_quiet", { status: "content_posted" });
  // The team saves the campaign name as "the name in Amazon Attribution" on the creator's link.
  await db.attributionLink.create({ data: { campaignCreatorId: marisol.id, url: "https://www.amazon.com/dp/B0TESTLINK?maas=m_marisol&ref_=aa_maas", maas: "m_marisol", asin: "B0TESTLINK", adGroupName: "Marisol Vance- Ruffle Tablecloth", addedById: user.id } });
  const from = new Date("2026-11-01T00:00:00Z");
  const to = new Date("2026-11-30T00:00:00Z");

  // A campaign-level file has no dates: the person must say which.
  assert.match((await importAttribution({ brandId, userId: user.id, fileName: "campaigns.csv", grid: CAMPAIGNS_FILE }) as { error: string }).error, /no dates/);
  const first = await importAttribution({ brandId, userId: user.id, fileName: "campaigns.csv", grid: CAMPAIGNS_FILE, from, to });
  assert.ok(first.ok);
  if (!first.ok) return;
  assert.deepEqual([first.level, first.rows, first.matchedRows, first.creators, first.noData, first.merged, first.otherCampaigns], ["campaign", 4, 1, 1, 1, 1, 0]);
  assert.deepEqual(first.unmatched.map((row) => row.adGroup).sort(), ["Holiday Sale", "Quiet Creator- Napkins", "wyrd_0a1b2c3d4e5f607_5"]);
  const record = await db.reportImport.findFirstOrThrow({ where: { brandId: "test", fileName: "campaigns.csv" }, orderBy: { createdAt: "desc" } });
  assert.deepEqual([record.kind, record.level, record.noDataRows], ["attribution", "campaign", 1], "the import says which level the file was");
  assert.deepEqual(await attributionTotals(creators), { clicks: 1304, detailPageViews: 2510, addToCarts: 45, purchases: 7, unitsSold: 0, productSales: 1100, brandReferralBonus: 110 });
  // Rows that matched nobody are kept by name for later, never as creator sales.
  assert.equal(await db.attributionNameStat.count({ where: { brandId: "test", importId: record.id } }), 3);

  // "Not a creator": the name leaves the not-matched list and is added up apart.
  await db.attributionNotCreator.create({ data: { brandId: "test", name: "Holiday Sale", nameKey: adGroupKey("Holiday Sale"), markedById: user.id } });
  const names = await brandNames("test", creators);
  assert.deepEqual(names.unmatched.map((row) => row.name).sort(), ["Quiet Creator- Napkins", "wyrd_0a1b2c3d4e5f607_5"]);
  assert.match(names.unmatched.find((row) => row.name.startsWith("wyrd_"))?.hint ?? "", /Wayward/);
  assert.deepEqual(names.notCreator.map((row) => row.name), ["Holiday Sale"]);
  const period = resolvePeriod("custom", "2026-11-01", "2026-11-30");
  const others = await otherCampaigns("test", period);
  assert.deepEqual([others.totals.purchases, others.totals.productSales, others.names.map((row) => row.name)], [27, 2418.37, ["Holiday Sale"]]);
  // The same file again: the mark holds, nothing counts twice, and the creator total never includes the other campaigns.
  const again = await importAttribution({ brandId, userId: user.id, fileName: "campaigns.csv", grid: CAMPAIGNS_FILE, from, to });
  assert.ok(again.ok && again.otherCampaigns === 1 && !again.unmatched.some((row) => row.adGroup === "Holiday Sale"));
  assert.equal((await otherCampaigns("test", period)).totals.productSales, 2418.37);
  assert.equal((await attributionTotals(creators)).productSales, 1100);

  // Link to a creator without a tag link: a link holding only the name. Two such links may exist (no tag, no clash),
  // and the figures already uploaded for the name are attached at once (the name typed in another case still matches).
  const attached = await db.$transaction(async (tx) => {
    const link = await tx.attributionLink.create({ data: { campaignCreatorId: quiet.id, url: null, maas: null, asin: null, adGroupName: "WYRD_0a1b2c3d4e5f607_5", addedById: user.id } });
    return reattachName(tx, { brandId: "test", linkId: link.id, nameKey: adGroupKey("WYRD_0a1b2c3d4e5f607_5") });
  });
  assert.deepEqual(attached, { rows: 1, purchases: 3, productSales: 210 });
  await db.attributionLink.create({ data: { campaignCreatorId: quiet.id, url: null, maas: null, adGroupName: "Quiet Creator- Napkins", addedById: user.id } });
  assert.equal(await db.attributionLink.count({ where: { campaignCreatorId: quiet.id, maas: null } }), 2);
  assert.equal((await attributionByInfluencer(creators)).get(quiet.influencerId)?.purchases, 3, "the linked name's orders count for the creator without a new upload");
  assert.deepEqual((await brandNames("test", creators)).unmatched, [], "linked names are no longer listed");
  // The next upload matches the name itself and replaces those days instead of adding to them.
  const third = await importAttribution({ brandId, userId: user.id, fileName: "campaigns.csv", grid: CAMPAIGNS_FILE, from, to });
  assert.ok(third.ok && third.matchedRows === 3 && third.creators === 2);
  assert.equal((await attributionByInfluencer(creators)).get(quiet.influencerId)?.purchases, 3);

  // Products in one campaign: the campaign is suggested by its totals and the products show per creator.
  const options = await productFileOptions("test", creators);
  const marisolOption = options.find((option) => option.name === "Marisol Vance- Ruffle Tablecloth");
  assert.deepEqual([marisolOption?.purchases, marisolOption?.productSales, marisolOption?.from, marisolOption?.to], [7, 1100, "2026-11-01", "2026-11-30"]);
  assert.ok(options.some((option) => option.name === "Holiday Sale"), "names from the latest Campaigns upload are offered too");
  await db.product.create({ data: { brandId: "test", sku: "TEST-TC-01", asin: "B0TESTAAA1", title: "Invented Tablecloth" } });
  const productImport = await importAttributionProducts({ brandId, userId: user.id, fileName: "products.csv", grid: PRODUCTS_FILE, name: "Marisol Vance- Ruffle Tablecloth", from, to });
  assert.ok(productImport.ok);
  if (!productImport.ok) return;
  assert.deepEqual([productImport.products, productImport.matched, productImport.purchases, productImport.sales, productImport.noData, productImport.unmatched], [2, 1, 7, 1100, 1, ["B0TESTAAA2"]]);
  // Uploaded again for the same campaign and dates: replaced, not added.
  assert.ok((await importAttributionProducts({ brandId, userId: user.id, fileName: "products.csv", grid: PRODUCTS_FILE, name: "marisol vance- ruffle tablecloth", from, to })).ok);
  assert.equal(await db.attributionProductStat.count({ where: { brandId: "test" } }), 2);
  const report = await amazonBrandReport("test", creators, period, bucketRanges(period));
  const marisolProducts = report.byProduct.filter((row) => row.influencerId === marisol.influencerId);
  assert.deepEqual(marisolProducts.map((row) => [row.source, row.asin, row.totals.purchases, row.product?.sku ?? null]).sort(), [["productFile", "B0TESTAAA1", 4, "TEST-TC-01"], ["productFile", "B0TESTAAA2", 3, null]], "the Products file replaces the link's single product page");
  const quietProducts = report.byProduct.filter((row) => row.influencerId === quiet.influencerId);
  assert.deepEqual(quietProducts.map((row) => [row.source, row.totals.purchases]), [["nameOnly", 3]], "a name-only link's products are not known");
  assert.equal(report.totals.productSales, 1310, "creator totals: Marisol and the linked name, never the Holiday Sale");

  // Brand separation as before: a Campaigns file that is mostly the other brand's names is refused.
  const elsewhere = await db.campaign.create({ data: { name: "elsewhere-campaigns", brandId: "ridhi", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const rows: string[][] = [CAMPAIGNS_FILE[0]];
  for (const name of ["rc_one", "rc_two", "rc_three"]) {
    const other = await makeCreator(elsewhere.id, name);
    await db.attributionLink.create({ data: { campaignCreatorId: other.id, url: null, maas: null, adGroupName: `Person ${name}- Quilt ${creatorCode(other.id)}`, addedById: user.id } });
    rows.push([`Person ${name}- Quilt ${creatorCode(other.id)}`, "9", "9", "1", "1", "$40.00", ""]);
  }
  assert.match((await importAttribution({ brandId, userId: user.id, fileName: "ridhi-campaigns.csv", grid: rows, from, to }) as { error: string }).error, /belong to Ridhi Block Print/);
  // A Products file of the other brand's products is refused too.
  for (const [index, asin] of ["B0RIDHIPF1", "B0RIDHIPF2", "B0RIDHIPF3"].entries()) await db.product.create({ data: { brandId: "ridhi", sku: `RB-PF-${index}`, asin, title: "Quilt" } });
  const ridhiProducts = [PRODUCTS_FILE[0], ...["B0RIDHIPF1", "B0RIDHIPF2", "B0RIDHIPF3"].map((asin) => ["Quilt", asin, "1", "1", "1", "$10.00"])];
  assert.match((await importAttributionProducts({ brandId, userId: user.id, fileName: "ridhi-products.csv", grid: ridhiProducts, name: "Holiday Sale", from, to }) as { error: string }).error, /belong to Ridhi Block Print/);
});

test("Amazon Attribution: an earlier summary cut by a new file keeps its other days with their share, rounded so the parts never exceed the whole", async () => {
  const { partsOutside } = await import("@/lib/amazon-import");
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const row = { periodStart: day("2026-11-01"), periodEnd: day("2026-11-30"), clicks: 31, purchases: 1, unitsSold: 1, productSales: 100.01, brandReferralBonus: null };
  // A rolling range: the new file starts mid-way and runs past the end, so only the days before are left.
  const before = partsOutside(row, day("2026-11-16"), day("2026-12-15"));
  assert.deepEqual(before.map((part) => [iso(part.periodStart), iso(part.periodEnd), part.clicks, part.purchases, part.productSales, part.brandReferralBonus]), [["2026-11-01", "2026-11-15", 16, 1, 50.01, null]]);
  // A file inside the summary: the days before and after, together never more than the whole.
  const both = partsOutside(row, day("2026-11-11"), day("2026-11-20"));
  assert.deepEqual(both.map((part) => [iso(part.periodStart), iso(part.periodEnd)]), [["2026-11-01", "2026-11-10"], ["2026-11-21", "2026-11-30"]]);
  assert.equal(both.reduce((sum, part) => sum + (part.clicks ?? 0), 0), Math.round((31 * 20) / 30));
  assert.equal(Math.round(both.reduce((sum, part) => sum + (part.productSales ?? 0), 0) * 100), Math.round((10001 * 20) / 30));
  // A Products row has no clicks or units: none are made up.
  assert.ok(!("clicks" in partsOutside({ periodStart: row.periodStart, periodEnd: row.periodEnd, purchases: 3, productSales: 30 }, day("2026-11-16"), day("2026-12-15"))[0]));
  // A file that covers the whole summary leaves nothing of it.
  assert.deepEqual(partsOutside(row, day("2026-10-01"), day("2026-12-31")), []);
});

test("Amazon Attribution review fixes: names from every level stay listed, no figure counts twice, overlapping and wrong uploads are handled", async () => {
  const { importAttribution, importAttributionProducts, reattachName, countedAtOtherLevel, removeAttributionImport } = await import("@/lib/amazon-import");
  const { adGroupKey } = await import("@/lib/amazon-reports");
  const { amazonBrandReport, attributionByInfluencer } = await import("@/lib/amazon-stats");
  const { brandNames, productFileOptions } = await import("@/lib/attribution-names");
  const { unmatchedFromUploads } = await import("@/lib/report-status");
  const { matchByTotals } = await import("@/lib/attribution-match");
  const { resolvePeriod, bucketRanges } = await import("@/lib/report-period");
  // Its own brand, so earlier tests' uploads do not show in its lists.
  const brandId = "cotton-print-club" as const;
  const user = await db.user.create({ data: { name: "review fixes admin", email: "review-fixes@example.com", passwordHash: "x", role: "admin" } });
  const campaign = await db.campaign.create({ data: { name: "review-fixes", brandId, brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const creators = { campaignId: campaign.id };
  const ava = await makeCreator(campaign.id, "rf_ava", { status: "content_posted" });
  const ben = await makeCreator(campaign.id, "rf_ben", { status: "content_posted" });
  const cal = await makeCreator(campaign.id, "rf_cal", { status: "content_posted" });
  // Ava's tag link is an ad group inside her campaign; Cal's link uses his campaign's name.
  await db.attributionLink.create({ data: { campaignCreatorId: ava.id, url: "https://www.amazon.com/dp/B0CPCREVA1?maas=m_rf_ava&ref_=aa_maas", maas: "m_rf_ava", asin: "B0CPCREVA1", adGroupName: "IG_@rf_ava_q1", addedById: user.id } });
  await db.attributionLink.create({ data: { campaignCreatorId: cal.id, url: "https://www.amazon.com/dp/B0CPCREVC1?maas=m_rf_cal&ref_=aa_maas", maas: "m_rf_cal", asin: "B0CPCREVC1", adGroupName: "Cal Moss- Throw", addedById: user.id } });
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  const campaignsHeader = ["Campaigns", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"];
  const campaigns = [
    campaignsHeader,
    ["Ava Stone- Quilt", "300", "500", "20", "5", "$310.00", ""],
    ["Ben Hart- Runner", "1,020", "900", "30", "4", "$287.40", ""],
    ["Cal Moss- Throw", "200", "300", "10", "6", "$600.00", ""],
    ["wyrd_0f0f0f0f0f0f_5", "50", "60", "2", "1", "$10.00", ""],
    ["Promo Ads", "3,000", "4,000", "90", "2", "$50.00", ""],
  ];
  const adGroups = [
    ["Ad group", "Channel", "Publisher", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"],
    ["IG_@rf_ava_q1", "Social", "Instagram", "120", "200", "8", "2", "$124.00", ""],
    ["wyrd_ag00ag00ag00_5", "Display", "Display - Other", "10", "10", "1", "1", "$20.00", ""],
  ];

  // Cal's October, then the Campaigns file and one campaign's Ad groups file for November.
  assert.ok((await importAttribution({ brandId, userId: user.id, fileName: "october.csv", grid: [campaignsHeader, ["Cal Moss- Throw", "100", "100", "5", "3", "$300.00", ""]], from: day("2026-10-01"), to: day("2026-10-31") })).ok);
  const november = await importAttribution({ brandId, userId: user.id, fileName: "campaigns.csv", grid: campaigns, from: day("2026-11-01"), to: day("2026-11-30") });
  assert.ok(november.ok && november.level === "campaign" && november.matchedRows === 1);
  assert.ok((await importAttribution({ brandId, userId: user.id, fileName: "adgroups.csv", grid: adGroups, from: day("2026-11-01"), to: day("2026-11-30") })).ok);

  // The Ad groups file does not hide the Campaigns file's names: both lists show, on the Amazon page and in the status strip.
  const listed = ["Ava Stone- Quilt", "Ben Hart- Runner", "Promo Ads", "wyrd_0f0f0f0f0f0f_5", "wyrd_ag00ag00ag00_5"];
  assert.deepEqual((await brandNames(brandId, creators)).unmatched.map((row) => row.name).sort(), listed);
  assert.deepEqual((await unmatchedFromUploads(brandId)).map((row) => row.adGroup).sort(), listed);
  assert.equal((await brandNames(brandId, creators)).unmatched.find((row) => row.name === "Ben Hart- Runner")?.productSales, 287.4, "sales come from the upload the name is listed from");

  // Linking a campaign name to a creator whose ad group inside it already counts the same days: flagged, never silent.
  assert.equal(await db.$transaction((tx) => countedAtOtherLevel(tx, brandId, ava.influencerId, adGroupKey("Ava Stone- Quilt"))), "IG_@rf_ava_q1");
  assert.equal(await db.$transaction((tx) => countedAtOtherLevel(tx, brandId, ben.influencerId, adGroupKey("Ben Hart- Runner"))), null, "nothing else counted for Ben");

  // Ben's campaign linked by name: the Products picker shows its figures once, so the file's totals still pick it.
  await db.$transaction(async (tx) => {
    const link = await tx.attributionLink.create({ data: { campaignCreatorId: ben.id, url: null, maas: null, asin: null, adGroupName: "Ben Hart- Runner", addedById: user.id } });
    return reattachName(tx, { brandId, linkId: link.id, nameKey: adGroupKey("Ben Hart- Runner") });
  });
  const options = await productFileOptions(brandId, creators);
  const benOption = options.find((option) => adGroupKey(option.name) === adGroupKey("Ben Hart- Runner"));
  assert.deepEqual([benOption?.purchases, benOption?.productSales], [4, 287.4], "not doubled by the kept rows");
  assert.equal(matchByTotals(options, { purchases: 4, productSales: 287.4 }), "Ben Hart- Runner");
  assert.ok(!(await brandNames(brandId, creators)).unmatched.some((row) => row.name === "Ben Hart- Runner"));

  // A name already copied onto a link, now removed, is never copied again onto a second link.
  const first = await db.$transaction(async (tx) => {
    const link = await tx.attributionLink.create({ data: { campaignCreatorId: ava.id, url: null, maas: null, adGroupName: "Promo Ads", addedById: user.id } });
    return { link, attached: await reattachName(tx, { brandId, linkId: link.id, nameKey: adGroupKey("Promo Ads") }) };
  });
  assert.equal(first.attached.rows, 1);
  await db.attributionLink.update({ where: { id: first.link.id }, data: { archived: true } });
  const second = await db.$transaction(async (tx) => {
    const link = await tx.attributionLink.create({ data: { campaignCreatorId: ben.id, url: null, maas: null, adGroupName: "promo ads", addedById: user.id } });
    return { link, attached: await reattachName(tx, { brandId, linkId: link.id, nameKey: adGroupKey("promo ads") }) };
  });
  assert.deepEqual(second.attached, { rows: 0, purchases: 0, productSales: 0 });
  assert.equal(await db.attributionStat.count({ where: { linkId: second.link.id } }), 0);
  await db.attributionLink.delete({ where: { id: second.link.id } });

  // A rolling range (15 Nov to 14 Dec after 1 to 30 Nov) is taken, not refused: November's totals keep 1 to 14 Nov.
  const rolling = await importAttribution({ brandId, userId: user.id, fileName: "campaigns-rolling.csv", grid: campaigns, from: day("2026-11-15"), to: day("2026-12-14") });
  assert.ok(rolling.ok && rolling.trimmed > 0);
  const covering = async (where: { nameKey?: string; linkId?: string }, at: string) =>
    where.linkId ? db.attributionStat.count({ where: { linkId: where.linkId, periodStart: { lte: day(at) }, periodEnd: { gte: day(at) } } }) : db.attributionNameStat.count({ where: { brandId, nameKey: where.nameKey, periodStart: { lte: day(at) }, periodEnd: { gte: day(at) } } });
  assert.equal(await covering({ nameKey: adGroupKey("wyrd_0f0f0f0f0f0f_5") }, "2026-11-20"), 1, "one total per day for a kept name");
  assert.equal(await covering({ nameKey: adGroupKey("wyrd_0f0f0f0f0f0f_5") }, "2026-11-05"), 1, "the earlier days are kept");
  const calLink = await db.attributionLink.findFirstOrThrow({ where: { maas: "m_rf_cal" } });
  assert.equal(await covering({ linkId: calLink.id }, "2026-11-20"), 1, "one total per day for a creator link");

  // Products files for overlapping dates: the earlier one keeps only its other days, so none counts twice.
  const productsHeader = ["Product", "SKU/ASIN", "Total DPV", "Total ATC", "Total purchases", "Total product sales"];
  const products = [productsHeader, ["Invented Throw", "B0CPCREVC1", "100", "5", "4", "$400.00"], ["Invented Pillow", "B0CPCREVC2", "50", "2", "2", "$200.00"]];
  assert.ok((await importAttributionProducts({ brandId, userId: user.id, fileName: "cal-products.csv", grid: products, name: "Cal Moss- Throw", from: day("2026-11-01"), to: day("2026-11-30") })).ok);
  assert.ok((await importAttributionProducts({ brandId, userId: user.id, fileName: "cal-products-rolling.csv", grid: products, name: "Cal Moss- Throw", from: day("2026-11-15"), to: day("2026-12-14") })).ok);
  for (const at of ["2026-11-05", "2026-11-20", "2026-12-10"]) {
    assert.equal(await db.attributionProductStat.count({ where: { brandId, nameKey: adGroupKey("Cal Moss- Throw"), asin: "B0CPCREVC1", periodStart: { lte: day(at) }, periodEnd: { gte: day(at) } } }), 1, `one Products total covers ${at}`);
  }

  // Creator by product keeps the days no Products file covers (Cal's October) on the link's product page, so it adds up.
  const period = resolvePeriod("custom", "2026-10-01", "2026-11-30");
  const report = await amazonBrandReport(brandId, creators, period, bucketRanges(period));
  const calRows = report.byProduct.filter((row) => row.influencerId === cal.influencerId);
  assert.ok(calRows.some((row) => row.source === "link" && row.asin === "B0CPCREVC1" && row.totals.productSales >= 299), "October's sales stay on the link's product");
  assert.ok(calRows.some((row) => row.source === "productFile"), "November shows the file's products");
  const calTotal = report.creators.find((row) => row.influencerId === cal.influencerId)?.totals;
  // The file's figures are its own (Amazon's per-product split), so only the link's October part is compared exactly.
  assert.ok(calTotal && calTotal.productSales >= 300);

  // An upload with the wrong dates is taken back out; the other brand cannot remove it.
  const octoberImport = await db.reportImport.findFirstOrThrow({ where: { brandId, fileName: "october.csv" } });
  assert.equal(await removeAttributionImport({ importId: octoberImport.id, brandId: "ridhi", userId: user.id }), null);
  assert.ok(await db.reportImport.findUnique({ where: { id: octoberImport.id } }));
  assert.ok(await removeAttributionImport({ importId: octoberImport.id, brandId, userId: user.id }));
  assert.equal(await db.reportImport.findUnique({ where: { id: octoberImport.id } }), null);
  assert.equal(await db.attributionStat.count({ where: { importId: octoberImport.id } }), 0);
  assert.equal((await attributionByInfluencer(creators, { from: day("2026-10-01"), to: day("2026-11-01") })).get(cal.influencerId)?.productSales ?? 0, 0, "October's figures are gone");

  // The lock the link actions take works on this database.
  await db.$transaction((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"attribution-names:test"}))`);
});

test("Amazon Attribution review fixes 2: Undo keeps a name linkable, a linked name never counts as Other, a campaign and its own ad groups never both count", async () => {
  const { importAttribution, nestedCounted, campaignWithLinkedAdGroup, parentCounted } = await import("@/lib/amazon-import");
  const { adGroupKey } = await import("@/lib/amazon-reports");
  const { brandNames, otherCampaigns } = await import("@/lib/attribution-names");
  const { resolvePeriod } = await import("@/lib/report-period");
  const brandId = "cotton-print-club" as const;
  const user = await db.user.create({ data: { name: "review fixes 2 admin", email: "review-fixes-2@example.com", passwordHash: "x", role: "admin" } });
  const campaign = await db.campaign.create({ data: { name: "review-fixes-2", brandId, brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const creators = { campaignId: campaign.id };
  const nia = await makeCreator(campaign.id, "nx_nia", { status: "content_posted" });
  const omar = await makeCreator(campaign.id, "nx_omar", { status: "content_posted" });
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  const from = day("2026-09-01");
  const to = day("2026-09-30");
  const campaigns = [
    ["Campaigns", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"],
    ["Nia Pole- Quilt", "410", "520", "12", "3", "$187.25", ""],
    ["Banner Promo NX", "2,150", "3,005", "70", "4", "$96.10", ""],
    ["wyrd_9a9a9a9a9a9a_5", "35", "40", "1", "1", "$22.40", ""],
  ];

  // Marked before an upload, then the mark taken off: the name is listed again, ready to link, with no new upload.
  await db.attributionNotCreator.create({ data: { brandId, name: "wyrd_9a9a9a9a9a9a_5", nameKey: adGroupKey("wyrd_9a9a9a9a9a9a_5"), markedById: user.id } });
  const first = await importAttribution({ brandId, userId: user.id, fileName: "nx-campaigns.csv", grid: campaigns, from, to });
  assert.ok(first.ok && !first.unmatched.some((row) => row.adGroup.startsWith("wyrd_")), "a marked name is not in the stored not-matched list");
  await db.attributionNotCreator.updateMany({ where: { brandId, nameKey: adGroupKey("wyrd_9a9a9a9a9a9a_5") }, data: { removedAt: new Date() } });
  const listed = (await brandNames(brandId, creators)).unmatched.find((row) => row.name === "wyrd_9a9a9a9a9a9a_5");
  assert.ok(listed, "after Undo the name shows in the not-matched list again");
  assert.deepEqual([listed?.clicks, listed?.purchases, listed?.productSales], [35, 1, 22.4]);

  // A name marked Not a creator and then used by a link (a saved tag renamed to it) counts for the creator only.
  await db.attributionNotCreator.create({ data: { brandId, name: "Banner Promo NX", nameKey: adGroupKey("Banner Promo NX"), markedById: user.id } });
  const period = resolvePeriod("custom", "2026-09-01", "2026-09-30");
  assert.equal((await otherCampaigns(brandId, period)).totals.productSales, 96.1);
  const omarLink = await db.attributionLink.create({ data: { campaignCreatorId: omar.id, url: "https://www.amazon.com/dp/B0NXOMAR01?maas=m_nx_omar&ref_=aa_maas", maas: "m_nx_omar", asin: "B0NXOMAR01", adGroupName: "Omar old name", addedById: user.id } });
  await db.attributionLink.update({ where: { id: omarLink.id }, data: { adGroupName: "Banner Promo NX" } });
  assert.equal((await otherCampaigns(brandId, period)).totals.productSales, 0, "a linked name is never added up under Other as well");
  // The rename in saveAttributionLink takes the mark off and attaches the kept figures, as for a new link.
  const source = readFileSync("src/actions/amazon.ts", "utf8");
  const save = source.slice(source.indexOf("export async function saveAttributionLink("), source.indexOf("export async function archiveAttributionLink("));
  assert.match(save, /if \(!taken \|\| adGroupKey\(taken\.adGroupName\) !== nameKey\) \{\s*await reattachName\(tx, \{ brandId, linkId: linkId!, nameKey \}\);\s*await tx\.attributionNotCreator\.updateMany/);

  // One campaign's Ad groups file, with the campaign it came from: its ad groups and the campaign never both count unseen.
  await db.attributionLink.create({ data: { campaignCreatorId: nia.id, url: null, maas: null, adGroupName: "Nia Pole- Quilt", addedById: user.id } });
  const adGroups = [
    ["Ad group", "Channel", "Publisher", "Click-throughs", "Total DPV", "Total ATC", "Total purchases", "Total product sales", "Brand Referral Bonus"],
    ["IG_nx_omar_side", "Social", "Instagram", "60", "70", "3", "1", "$61.00", ""],
    ["wyrd_8b8b8b8b8b8b_5", "Display", "Display - Other", "12", "14", "1", "1", "$31.50", ""],
  ];
  await db.attributionLink.create({ data: { campaignCreatorId: omar.id, url: null, maas: null, adGroupName: "IG_nx_omar_side", addedById: user.id } });
  const withParent = await importAttribution({ brandId, userId: user.id, fileName: "nx-adgroups.csv", grid: adGroups, from, to, parent: "Nia Pole- Quilt" });
  assert.ok(withParent.ok && withParent.level === "adGroup" && withParent.parent === "Nia Pole- Quilt");
  assert.match(withParent.ok ? (withParent.warning ?? "") : "", /already counts for .* twice/s, "the upload warns that the campaign and its linked ad group both count");
  const record = await db.reportImport.findFirstOrThrow({ where: { brandId, fileName: "nx-adgroups.csv" } });
  assert.deepEqual([record.parentName, record.parentKey], ["Nia Pole- Quilt", adGroupKey("Nia Pole- Quilt")]);
  assert.match((await parentCounted(db, brandId, adGroupKey("Nia Pole- Quilt"))) ?? "", /counts for/);
  // Linking an ad group of a linked campaign, or marking a campaign whose ad group is linked, is flagged.
  assert.match((await nestedCounted(db, brandId, adGroupKey("wyrd_8b8b8b8b8b8b_5"))) ?? "", /ad group inside the campaign "Nia Pole- Quilt"/);
  assert.match((await campaignWithLinkedAdGroup(db, brandId, adGroupKey("Nia Pole- Quilt"))) ?? "", /IG_nx_omar_side/);
  assert.equal(await campaignWithLinkedAdGroup(db, brandId, adGroupKey("Banner Promo NX")), null, "a campaign with no Ad groups upload is never flagged");
  // An Ad groups file uploaded with no campaign still works (older uploads, the daily report): nothing is flagged.
  const noParent = await importAttribution({ brandId, userId: user.id, fileName: "nx-adgroups-2.csv", grid: adGroups, from: day("2026-08-01"), to: day("2026-08-31") });
  assert.ok(noParent.ok && noParent.parent === null && noParent.warning === null);
});

test("Amazon Attribution actions: signed in, inside the brand, a person always confirms, nothing linked by itself", () => {
  const source = readFileSync("src/actions/amazon.ts", "utf8");
  for (const name of ["searchAttributionCreators", "linkAttributionName", "markNotCreator", "uploadAttributionProducts"]) {
    const start = source.indexOf(`export async function ${name}(`);
    assert.ok(start > 0, `${name} exists`);
    const body = source.slice(start, source.indexOf("\nexport ", start + 10) > 0 ? source.indexOf("\nexport ", start + 10) : undefined);
    assert.ok(body.indexOf("requireUser()") > 0 && body.indexOf("namesBrand(user,") > body.indexOf("requireUser()"), `${name}: signed in, then the brand checked`);
  }
  assert.match(source, /function namesBrand[\s\S]*?withinBrand\(allowed\(user\), brandId\)/, "the brand must be one the person may change");
  const link = source.slice(source.indexOf("export async function linkAttributionName("));
  assert.ok(link.indexOf("...scope.creators") > 0 && link.indexOf("knownBrandName(brandId, nameKey)") > 0, "only a creator and a name of that brand");
  // The "name already used" checks run inside the transaction, under the brand's lock, so two people at once cannot both pass;
  // a removed link's name counts as used; a creator already counted at the other level needs the person's Link anyway.
  const save = source.slice(source.indexOf("export async function saveAttributionLink("), source.indexOf("export async function archiveAttributionLink("));
  assert.ok(save.indexOf("lockBrandNames(tx, brandId)") > 0 && save.indexOf("lockBrandNames(tx, brandId)") < save.indexOf("reattachName("), "save: locked before the name check");
  assert.match(save, /clash\.archived/, "save: a removed link's name is refused too");
  const linkBody = link.slice(0, link.indexOf("\nexport "));
  assert.ok(linkBody.indexOf("lockBrandNames(tx, brandId)") > 0 && linkBody.indexOf("lockBrandNames(tx, brandId)") < linkBody.indexOf("attributionLink.create("), "link: locked before the name check");
  assert.ok(linkBody.indexOf("countedAtOtherLevel(") > 0 && linkBody.indexOf("countBoth !== true") > 0, "link: counted twice needs the person's choice");
  const remove = source.slice(source.indexOf("export async function removeAttributionUpload("));
  assert.ok(remove.indexOf("requireUser()") > 0 && remove.indexOf("brandsIn(allowed(user))") > remove.indexOf("requireUser()") && remove.indexOf("withinBrand(allowed(user)") > 0, "remove: signed in, only a brand the person may change");
  // Suggestions only preselect: the page never links without the Confirm click.
  const names = readFileSync("src/components/attribution-names.tsx", "utf8");
  assert.equal((names.match(/linkAttributionName\(/g) ?? []).length, 1);
  assert.ok(names.indexOf("async function confirm()") < names.indexOf("linkAttributionName("), "linking happens only in confirm()");
  assert.doesNotMatch(readFileSync("src/lib/amazon-import.ts", "utf8"), /attributionLink\.(create|update)/, "an import never creates or moves a link");
});

test("Business Reports give monthly units per product, replace a month when uploaded again, and refuse the other brand's file", async () => {
  const { importBusinessReport, monthFromField } = await import("@/lib/amazon-import");
  const { unitsByMonth } = await import("@/lib/amazon-stats");
  const { user, campaign } = await makeUserAndCampaign("business", ["home decor"]);
  await db.product.create({ data: { brandId: "ridhi", sku: "BR-TC-01", asin: "B0BRTABLE1", title: "Tablecloth" } });
  await db.product.create({ data: { brandId: "ridhi", sku: "BR-NP-01", asin: "B0BRNAPKN1", title: "Napkins" } });
  for (const [index, asin] of ["B0CPCOTHR1", "B0CPCOTHR2", "B0CPCOTHR3", "B0CPCOTHR4"].entries()) {
    await db.product.create({ data: { brandId: "cotton-print-club", sku: `CPC-X-${index}`, asin, title: "Quilt" } });
  }
  const october = monthFromField("2026-10", new Date("2026-10-30T00:00:00Z"))!;
  assert.equal(october.toISOString().slice(0, 10), "2026-10-01");
  assert.equal(monthFromField("2026-13"), null);
  assert.equal(monthFromField("2026-12", new Date("2026-10-30T00:00:00Z")), null, "not a future month");

  const header = ["(Child) ASIN", "Title", "SKU", "Units Ordered", "Ordered Product Sales"];
  const first = await importBusinessReport({ brandId: "ridhi", userId: user.id, fileName: "oct.csv", month: october, grid: [header, ["B0BRTABLE1", "Tablecloth", "BR-TC-01", "30", "$1,020.00"], ["B0BRNAPKN1", "Napkins", "BR-NP-01", "12", "$240.00"], ["B0UNKNOWN1", "Mystery", "", "1", "$9.99"]] });
  assert.ok(first.ok);
  if (first.ok) assert.deepEqual([first.products, first.matched, first.units, first.unmatched], [3, 2, 43, ["B0UNKNOWN1"]]);

  // The same month again replaces it: a product missing from the new file does not keep its old numbers.
  const corrected = await importBusinessReport({ brandId: "ridhi", userId: user.id, fileName: "oct-final.csv", month: october, grid: [header, ["B0BRTABLE1", "Tablecloth", "BR-TC-01", "33", "$1,122.00"]] });
  assert.ok(corrected.ok);
  assert.equal(await db.productMonthlySales.count({ where: { brandId: "ridhi", month: october } }), 1);

  // Creator links pointing at a product show their units beside the month's total.
  const creator = await makeCreator(campaign.id, "br_creator");
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
  const link = await db.attributionLink.create({ data: { campaignCreatorId: creator.id, url: "https://www.amazon.com/dp/B0BRTABLE1?maas=m_br&ref_=aa_maas", maas: "m_br", asin: "B0BRTABLE1", adGroupName: "br", addedById: user.id } });
  const importRow = await db.reportImport.create({ data: { brandId: "ridhi", kind: "attribution", fileName: "x", periodStart: october, periodEnd: october, rows: 1, matched: 1, importedById: user.id } });
  await db.attributionStat.create({ data: { linkId: link.id, periodStart: new Date("2026-10-15T00:00:00Z"), periodEnd: new Date("2026-10-15T00:00:00Z"), unitsSold: 4, purchases: 4, productSales: 136, importId: importRow.id } });
  const table = await unitsByMonth(["ridhi"], 2, new Date("2026-10-30T00:00:00Z"));
  assert.deepEqual(table.months.map((month) => month.toISOString().slice(0, 7)), ["2026-09", "2026-10"]);
  const tablecloth = table.groups.find((group) => group.title === "Tablecloth")!;
  assert.deepEqual([tablecloth.units[1], tablecloth.sales[1], tablecloth.fromCreators[1]], [33, 1122, 4]);
  assert.equal(table.totals.units[1], 33);

  // A Cotton Print Club file uploaded as Ridhi is refused, since each brand is its own seller account.
  const wrong = await importBusinessReport({ brandId: "ridhi", userId: user.id, fileName: "cpc.csv", month: october, grid: [header, ["B0CPCOTHR1", "Quilt", "", "3", "$90"], ["B0CPCOTHR2", "Quilt", "", "3", "$90"], ["B0CPCOTHR3", "Quilt", "", "3", "$90"], ["B0CPCOTHR4", "Quilt", "", "3", "$90"]] });
  assert.deepEqual(wrong, { ok: false, error: "Most products in this file belong to Cotton Print Club, not Ridhi Block Print. Check the brand and upload it again." });
  assert.equal(await db.productMonthlySales.count({ where: { brandId: "ridhi", month: october } }), 1, "the refused file changed nothing");
});

test("one-click Amazon orders: a preview first, one order however often the button is pressed, and Amazon's answers move the creator on", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { previewGiftForAmazon, sendGiftToAmazon, syncAmazonOrders, cancelAtAmazon } = await import("@/lib/mcf-flow");
  const { giftReference } = await import("@/lib/gifts");
  const { mcfConfigured, addressProblems, countryCode } = await import("@/lib/mcf");
  const { user, campaign } = await makeUserAndCampaign("mcf", ["home decor"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
  const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-MCF-01", title: "Tablecloth", stock: 9 } });
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });
  const gift = async (handle: string, overrides: Record<string, string> = {}) => {
    const creator = await makeCreator(campaign.id, handle, { status: "address_collected" });
    return db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status: "approved", ...sealAddress({ shipName: "Emma Walsh", address1: "12 Pine St", address2: null, city: "Portland", state: "or", postalCode: "97205", country: "United States", phone: null, ...overrides }) } });
  };

  // Switched on per brand: Ridhi has keys in this test, Cotton Print Club does not.
  assert.equal(mcfConfigured("ridhi"), true);
  assert.equal(mcfConfigured("cotton-print-club"), false);
  assert.equal(countryCode("United States"), "US");
  assert.deepEqual(addressProblems({ name: "x", addressLine1: "x", city: "x", postalCode: "x", countryCode: "US", stateOrRegion: "Oregon" }), ["the two-letter state"]);

  // A preview asks Amazon and changes nothing.
  const first = await gift("mcf_emma");
  const preview = await previewGiftForAmazon(first.id, scope);
  assert.ok(preview.ok);
  if (preview.ok) assert.deepEqual([preview.preview.fulfillable, preview.preview.feesUsd, preview.preview.earliestArrival], [true, 5.5, "2026-11-04T00:00:00Z"]);
  assert.equal((await db.giftOrder.findUniqueOrThrow({ where: { id: first.id } })).mcfSentAt, null);
  assert.equal(spapi.orders.size, 0, "nothing ordered by a preview");

  // Placing it: one order at Amazon under the portal's own reference, with the address Amazon needs.
  const sent = await sendGiftToAmazon(first.id, scope, user.id);
  assert.deepEqual(sent, { ok: true, reference: giftReference(first.id) });
  const placed = spapi.orders.get(giftReference(first.id))!;
  const address = placed.body.destinationAddress as Record<string, string>;
  assert.deepEqual([address.name, address.stateOrRegion, address.countryCode, placed.body.shippingSpeedCategory, placed.body.fulfillmentAction], ["Emma Walsh", "OR", "US", "Standard", "Ship"]);
  assert.deepEqual(placed.body.items, [{ sellerSku: "BR-MCF-01", sellerFulfillmentOrderItemId: `${giftReference(first.id)}-1`, quantity: 1 }]);
  let row = await db.giftOrder.findUniqueOrThrow({ where: { id: first.id } });
  assert.deepEqual([row.status, row.orderNumber], ["ordered", giftReference(first.id)]);
  // Pressing again never orders twice.
  assert.match((await sendGiftToAmazon(first.id, scope, user.id) as { error: string }).error, /already gone to Amazon/);
  assert.equal([...spapi.calls].filter((call) => call === "POST /fulfillmentOrders").length, 1);

  // A lost answer: Amazon has the order, so the portal counts it as sent rather than trying again.
  const lost = await gift("mcf_lost");
  spapi.createFails = "after-store";
  assert.ok((await sendGiftToAmazon(lost.id, scope, user.id)).ok);
  // A refusal gives the gift back, with Amazon's reason, so it can be fixed and sent again.
  const refused = await gift("mcf_refused");
  spapi.createFails = "reject";
  assert.match((await sendGiftToAmazon(refused.id, scope, user.id) as { error: string }).error, /Invalid postal code/);
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: refused.id } });
  assert.deepEqual([row.mcfSentAt, row.status, row.mcfError], [null, "approved", "Invalid postal code."]);
  spapi.createFails = "";
  // An address Amazon would reject is caught before anything is sent.
  const noState = await gift("mcf_nostate", { state: "Oregon" });
  assert.match((await previewGiftForAmazon(noState.id, scope) as { error: string }).error, /two-letter state/);
  // A gift that already went to Amazon with the Amazon file is linked, never ordered again.
  const viaFile = await gift("mcf_file");
  spapi.orders.set(giftReference(viaFile.id), { status: "Planning", tracking: null, packageStatus: "IN_TRANSIT", body: {} });
  const filePreview = await previewGiftForAmazon(viaFile.id, scope);
  assert.ok(filePreview.ok && filePreview.alreadyAtAmazon);
  const postsBefore = spapi.calls.filter((call) => call === "POST /fulfillmentOrders").length;
  assert.ok((await sendGiftToAmazon(viaFile.id, scope, user.id)).ok);
  assert.equal(spapi.calls.filter((call) => call === "POST /fulfillmentOrders").length, postsBefore, "no second order placed");
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: viaFile.id } });
  assert.deepEqual([row.status, row.mcfStatus], ["ordered", "Planning"], "linked with the status Amazon has, not a guess");
  // A brand without keys keeps using the Amazon file.
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "cotton-print-club" } });
  assert.match((await previewGiftForAmazon(noState.id, scope) as { error: string }).error, /not switched on for Cotton Print Club/);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });

  // Amazon ships it: the hourly sync records the tracking and the creator moves to "Product shipped".
  placed.tracking = "1Z999AA10123456784";
  placed.status = "Processing";
  let summary = await syncAmazonOrders();
  assert.ok(summary.shipped >= 1);
  const shippedRow = await db.giftOrder.findUniqueOrThrow({ where: { id: first.id }, include: { campaignCreator: true } });
  assert.deepEqual([shippedRow.status, shippedRow.carrier, shippedRow.trackingNumber, shippedRow.mcfStatus, shippedRow.mcfPackageNumber, shippedRow.trackingLink, shippedRow.campaignCreator.status], ["shipped", "UPS", "1Z999AA10123456784", "Processing", 7, "https://www.swiship.com/track?id=TBA1", "product_shipped"]);
  // It arrives: delivered on Amazon's date, and the content clock starts.
  placed.packageStatus = "DELIVERED";
  placed.status = "Complete";
  summary = await syncAmazonOrders();
  assert.ok(summary.delivered >= 1);
  const deliveredRow = await db.giftOrder.findUniqueOrThrow({ where: { id: first.id }, include: { campaignCreator: true } });
  assert.deepEqual([deliveredRow.status, deliveredRow.deliveredAt?.toISOString(), deliveredRow.campaignCreator.status], ["delivered", "2026-11-05T15:00:00.000Z", "content_expected"]);

  // An order Amazon gives up on becomes a problem for a person.
  spapi.orders.get(giftReference(lost.id))!.status = "Unfulfillable";
  await syncAmazonOrders();
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: lost.id } });
  assert.equal(row.status, "exception");
  assert.match(row.trackingStatus ?? "", /Amazon stopped the order \(Unfulfillable\)/);

  // Cancelling asks Amazon first: allowed while it waits, refused once it is being packed.
  const waiting = await gift("mcf_cancel");
  assert.ok((await sendGiftToAmazon(waiting.id, scope, user.id)).ok);
  const cancelled = await cancelAtAmazon(waiting.id);
  assert.ok(cancelled.ok && cancelled.sentAt instanceof Date);
  assert.equal(spapi.orders.get(giftReference(waiting.id))!.status, "Cancelled");
  const packing = await gift("mcf_packing");
  assert.ok((await sendGiftToAmazon(packing.id, scope, user.id)).ok);
  spapi.orders.get(giftReference(packing.id))!.status = "Processing";
  assert.match((await cancelAtAmazon(packing.id) as { error: string }).error, /already packing/);
  // One sign-in served every call in this test.
  assert.equal(spapi.tokenCalls, 1);
});

test("one-click Amazon orders: a send cut off half-way is settled, cancel follows what Amazon has, and a person's fix is not undone", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { previewGiftForAmazon, sendGiftToAmazon, syncAmazonOrders, cancelAtAmazon } = await import("@/lib/mcf-flow");
  const { giftReference } = await import("@/lib/gifts");
  const { user, campaign } = await makeUserAndCampaign("mcf2", ["home decor"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
  const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-MCF-02", title: "Napkins", stock: 9 } });
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });
  const gift = async (handle: string, data: Record<string, unknown> = {}) => {
    const creator = await makeCreator(campaign.id, handle, { status: "address_collected" });
    return db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status: "approved", ...sealAddress({ shipName: "Ada Moss", address1: "4 Elm Rd", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US", phone: null }), ...data } });
  };
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const posts = () => spapi.calls.filter((call) => call === "POST /fulfillmentOrders").length;
  const errorOf = (result: unknown) => (result as { error?: string }).error ?? "";

  // Amazon's other way of saying "no such order" (400 InvalidInput) is read as "none", so sending still works.
  spapi.notFoundAs400 = true;
  const modern = await gift("mcf2_modern");
  const modernPreview = await previewGiftForAmazon(modern.id, scope);
  assert.ok(modernPreview.ok && !modernPreview.alreadyAtAmazon);
  assert.ok((await sendGiftToAmazon(modern.id, scope, user.id)).ok);
  spapi.notFoundAs400 = false;

  // Amazon takes the order but then stops answering: the gift stays claimed, the person is told not to send it again.
  const cut = await gift("mcf2_cut");
  spapi.createFails = "after-store-down";
  assert.match(errorOf(await sendGiftToAmazon(cut.id, scope, user.id)), /do not send it again/);
  spapi.createFails = "";
  spapi.getFails = false;
  let row = await db.giftOrder.findUniqueOrThrow({ where: { id: cut.id } });
  assert.ok(row.mcfSentAt, "the claim is kept while Amazon cannot say");
  assert.equal(row.status, "approved");
  assert.match(errorOf(await sendGiftToAmazon(cut.id, scope, user.id)), /already gone to Amazon/);
  // The check leaves it alone while a send could still be under way, then links it.
  await syncAmazonOrders(new Date());
  assert.equal((await db.giftOrder.findUniqueOrThrow({ where: { id: cut.id } })).status, "approved");
  const settled = await syncAmazonOrders(later(3));
  assert.ok(settled.linked >= 1);
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: cut.id } });
  assert.deepEqual([row.status, row.orderNumber, row.mcfStatus, row.mcfError], ["ordered", giftReference(cut.id), "Received", null]);

  // Amazon unreachable from the start: nothing was ordered, so the check frees the gift to be sent again.
  const down = await gift("mcf2_down");
  spapi.getFails = true;
  const postsBefore = posts();
  assert.match(errorOf(await sendGiftToAmazon(down.id, scope, user.id)), /do not send it again/);
  assert.equal(posts(), postsBefore, "no order placed while Amazon could not be asked first");
  spapi.getFails = false;
  await syncAmazonOrders(later(3));
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: down.id } });
  assert.deepEqual([row.mcfSentAt, row.status], [null, "approved"]);
  assert.match(row.mcfError ?? "", /never received/);
  assert.ok((await sendGiftToAmazon(down.id, scope, user.id)).ok, "it can be sent again");

  // An order Amazon already stopped under this reference is for a person to look at, never "Link it".
  const stopped = await gift("mcf2_stopped");
  spapi.orders.set(giftReference(stopped.id), { status: "Invalid", tracking: null, packageStatus: "IN_TRANSIT", body: {} });
  assert.match(errorOf(await previewGiftForAmazon(stopped.id, scope)), /it is invalid/);

  // Cancelled in the portal while Amazon was taking it: Amazon is asked to cancel straight away.
  const racing = await gift("mcf2_race");
  spapi.onCreate = async () => {
    await db.giftOrder.update({ where: { id: racing.id }, data: { status: "cancelled" } });
  };
  assert.match(errorOf(await sendGiftToAmazon(racing.id, scope, user.id)), /cancelled/);
  spapi.onCreate = null;
  assert.equal(spapi.orders.get(giftReference(racing.id))!.status, "Cancelled");

  // Cancel asks Amazon what it has, also for a gift sent with the Amazon file (never through the button).
  const fileWaiting = await gift("mcf2_file_wait", { status: "ordered" });
  spapi.orders.set(giftReference(fileWaiting.id), { status: "Received", tracking: null, packageStatus: "IN_TRANSIT", body: {} });
  assert.deepEqual(await cancelAtAmazon(fileWaiting.id), { ok: true, sentAt: null });
  assert.equal(spapi.orders.get(giftReference(fileWaiting.id))!.status, "Cancelled");
  const filePacking = await gift("mcf2_file_pack", { status: "ordered" });
  spapi.orders.set(giftReference(filePacking.id), { status: "Processing", tracking: null, packageStatus: "IN_TRANSIT", body: {} });
  assert.match(errorOf(await cancelAtAmazon(filePacking.id)), /already packing/);
  // Nothing at Amazon, or an order Amazon itself stopped: the portal may cancel, and Amazon is not asked to.
  const nothing = await gift("mcf2_nothing");
  assert.deepEqual(await cancelAtAmazon(nothing.id), { ok: true, sentAt: null });
  const gaveUp = await gift("mcf2_gaveup", { status: "exception" });
  spapi.orders.set(giftReference(gaveUp.id), { status: "Unfulfillable", tracking: null, packageStatus: "IN_TRANSIT", body: {} });
  assert.ok((await cancelAtAmazon(gaveUp.id)).ok);
  assert.ok(!spapi.calls.includes(`PUT /fulfillmentOrders/${giftReference(gaveUp.id)}/cancel`));
  // A returned parcel (shipped, then marked a problem) can be closed.
  const returned = await gift("mcf2_returned", { status: "exception" });
  spapi.orders.set(giftReference(returned.id), { status: "Complete", tracking: null, packageStatus: "RETURNED", body: {} });
  assert.ok((await cancelAtAmazon(returned.id)).ok);
  // Amazon cannot be reached: refused, rather than guessing.
  spapi.getFails = true;
  assert.match(errorOf(await cancelAtAmazon(nothing.id)), /could not be reached/);
  spapi.getFails = false;

  // A delivery attempt is a note, not a problem; a parcel coming back is a problem; a person's fix stays.
  const parcel = await gift("mcf2_parcel");
  assert.ok((await sendGiftToAmazon(parcel.id, scope, user.id)).ok);
  const order = spapi.orders.get(giftReference(parcel.id))!;
  Object.assign(order, { status: "Complete", tracking: "1ZPARCEL0001", packageStatus: "DELIVERY_ATTEMPTED" });
  await syncAmazonOrders(new Date(), { firstGiftId: parcel.id });
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: parcel.id } });
  assert.deepEqual([row.status, row.trackingStatus, row.mcfPackageStatus, row.mcfPackageNumber], ["shipped", "In transit: delivery attempted", "DELIVERY_ATTEMPTED", order.pkg]);
  order.packageStatus = "RETURNING";
  await syncAmazonOrders(new Date(), { firstGiftId: parcel.id });
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: parcel.id } });
  assert.equal(row.status, "exception");
  assert.match(row.trackingStatus ?? "", /carrier reports returning/);
  await db.giftOrder.update({ where: { id: parcel.id }, data: { status: "shipped", trackingStatus: "Carrier re-routing it" } });
  await syncAmazonOrders(new Date(), { firstGiftId: parcel.id });
  row = await db.giftOrder.findUniqueOrThrow({ where: { id: parcel.id } });
  assert.deepEqual([row.status, row.trackingStatus], ["shipped", "Carrier re-routing it"], "the same Amazon status does not raise the problem again");

  // The check keeps to its time and to brands with keys.
  assert.equal((await syncAmazonOrders(new Date(), { budgetMs: -1 })).checked, 0);
  assert.equal((await syncAmazonOrders(new Date(), { brandIds: ["cotton-print-club"] })).checked, 0);
});

test("the Invite back list offers only proven creators, and inviting one adds them as Approved with a welcome-back message, never sending anything", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { inviteBackList, inviteBack } = await import("@/lib/invite-back");
  const { suggestedTemplate } = await import("@/lib/next-action");
  const { pickTemplate } = await import("@/lib/channels");
  const { user, campaign: past } = await makeUserAndCampaign("invite-past", ["home decor"]);
  await db.campaign.update({ where: { id: past.id }, data: { brandId: "ridhi", status: "completed" } });
  const next = await db.campaign.create({ data: { name: "invite-next", brandId: "ridhi", brief: "Spring linens.", nicheKeywords: [], negativeKeywords: [], status: "active" } });
  const other = await db.campaign.create({ data: { name: "invite-other-live", brandId: "ridhi", brief: "Other.", nicheKeywords: [], negativeKeywords: [], status: "active" } });
  const closed = await db.campaign.create({ data: { name: "invite-closed", brandId: "ridhi", brief: "Done.", nicheKeywords: [], negativeKeywords: [], status: "completed" } });
  const cpc = await db.campaign.create({ data: { name: "invite-cpc", brandId: "cotton-print-club", brief: "CPC.", nicheKeywords: [], negativeKeywords: [], status: "active" } });
  const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-INV-01", title: "Runner", stock: 5 } });
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });

  // A past collaboration: the outcome, and as many post links as given.
  const worked = async (handle: string, status: "completed" | "no_content", posts = 1) => {
    const link = await makeCreator(past.id, handle, { status });
    const profile = await db.socialProfile.findFirstOrThrow({ where: { influencerId: link.influencerId } });
    for (let index = 0; index < posts; index++) await db.post.create({ data: { campaignCreatorId: link.id, socialProfileId: profile.id, url: `https://www.instagram.com/p/${handle}${index}/` } });
    return link;
  };
  const star = await worked("inv_star", "completed", 2);
  const good = await worked("inv_good", "completed", 1);
  const risky = await worked("inv_risky", "no_content", 0);
  const archived = await worked("inv_archived", "completed", 2);
  await db.influencer.update({ where: { id: archived.influencerId }, data: { archived: true } });
  const suppressed = await worked("inv_suppressed", "completed", 2);
  await db.suppression.create({ data: { platform: "instagram", handle: "inv_suppressed", reason: "asked us to stop" } });
  const blocked = await worked("inv_blocked", "completed", 2);
  await db.campaignCreator.create({ data: { campaignId: cpc.id, influencerId: blocked.influencerId, status: "blacklisted" } });
  const busy = await worked("inv_busy", "completed", 2);
  await db.campaignCreator.create({ data: { campaignId: other.id, influencerId: busy.influencerId, status: "contacted" } });
  // The star had a gift ten days ago: inviting is fine, a new gift waits for a person until the repeat window ends.
  const giftedAt = new Date(Date.now() - 10 * DAY_MS);
  await db.giftOrder.create({ data: { campaignCreatorId: star.id, productId: product.id, status: "delivered", createdAt: giftedAt, ...sealAddress({ shipName: "Star", address1: "1 Main St", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US", phone: null }) } });

  // Proven only with the other brand: never offered for this brand's campaign, even to someone who sees both.
  const pastCpc = await db.campaign.create({ data: { name: "invite-past-cpc", brandId: "cotton-print-club", brief: "CPC past.", nicheKeywords: [], negativeKeywords: [], status: "completed" } });
  const cpcStar = await makeCreator(pastCpc.id, "inv_cpc_star", { status: "completed" });
  const cpcProfile = await db.socialProfile.findFirstOrThrow({ where: { influencerId: cpcStar.influencerId } });
  for (const index of [0, 1]) await db.post.create({ data: { campaignCreatorId: cpcStar.id, socialProfileId: cpcProfile.id, url: `https://www.instagram.com/p/inv_cpc_star${index}/` } });
  // Proven with both brands: only this brand's work counts here (one Ridhi post; three with Cotton Print Club).
  const both = await worked("inv_both", "completed", 1);
  const bothCpc = await db.campaignCreator.create({ data: { campaignId: pastCpc.id, influencerId: both.influencerId, status: "completed" } });
  for (const index of [0, 1, 2]) await db.post.create({ data: { campaignCreatorId: bothCpc.id, socialProfileId: (await db.socialProfile.findFirstOrThrow({ where: { influencerId: both.influencerId } })).id, url: `https://www.instagram.com/p/inv_both_cpc${index}/` } });

  const list = await inviteBackList(scope, next);
  const byId = new Map(list.map((row) => [row.id, row]));
  const mine = list.filter((row) => [star, good, risky, archived, suppressed, blocked, busy].some((link) => link.influencerId === row.id));
  // Only Stars and Good bets, never archived; those who can be invited come first, stars before good bets.
  assert.deepEqual(new Set(mine.map((row) => row.id)), new Set([star, good, suppressed, blocked, busy].map((link) => link.influencerId)));
  assert.equal(byId.has(cpcStar.influencerId), false, "a creator proven only for Cotton Print Club is not offered for a Ridhi campaign");
  assert.deepEqual([byId.get(both.influencerId)!.content, byId.get(both.influencerId)!.grade], [1, "good"], "only the Ridhi work counts for a Ridhi campaign");
  assert.equal(byId.get(star.influencerId)!.grade, "star");
  assert.equal(byId.get(good.influencerId)!.grade, "good");
  assert.deepEqual(mine.slice(0, 2).map((row) => row.id), [star.influencerId, good.influencerId]);
  assert.match(byId.get(suppressed.influencerId)!.blocked ?? "", /do-not-contact list: asked us to stop/);
  assert.equal(byId.get(blocked.influencerId)!.blocked, "Do not contact.", "a block in another brand stops the invite without naming it");
  assert.match(byId.get(busy.influencerId)!.busyIn ?? "", /invite-other-live \(Contacted\)/);
  assert.deepEqual(mine.filter((row) => row.invitable).map((row) => row.id), [star.influencerId, good.influencerId]);
  const giftAgain = byId.get(star.influencerId)!.giftAgainFrom!;
  assert.equal(Math.round((giftAgain.getTime() - giftedAt.getTime()) / DAY_MS), 90);
  assert.equal(byId.get(good.influencerId)!.giftAgainFrom, null);

  // Inviting: the proven ones join as Approved, the rest are skipped with the reason. Nothing is sent.
  const messagesBefore = await db.message.count();
  const result = await inviteBack({ campaignId: next.id, influencerIds: [star, good, suppressed, risky, busy, cpcStar].map((link) => link.influencerId), userId: user.id, scope });
  assert.ok(result.ok);
  if (result.ok) {
    assert.equal(result.invited, 2);
    assert.deepEqual(result.skipped.map((entry) => entry.name), ["Person inv_suppressed", "A creator", "Person inv_busy", "A creator"], "the other brand's star is refused like anyone not on the list");
    assert.equal(result.skipped[1].reason, "not on the Invite back list");
  }
  const joined = await db.campaignCreator.findUniqueOrThrow({ where: { campaignId_influencerId: { campaignId: next.id, influencerId: star.influencerId } } });
  assert.deepEqual([joined.status, joined.ownerId, joined.invitedBackAt !== null, joined.nextAction], ["approved", user.id, true, "Send the welcome-back message"]);
  assert.equal(suggestedTemplate(joined.status, joined.nextAction), "welcome_back");
  assert.equal(await db.message.count(), messagesBefore, "an invite never sends or logs a message");
  assert.equal(await db.campaignCreator.count({ where: { campaignId: next.id, influencerId: risky.influencerId } }), 0);
  const logged = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: joined.id, kind: "added_to_campaign" } });
  assert.match(logged.body, /Invited back to "invite-next" and approved for outreach: 2 posts delivered, 100% content rate/);
  // The log line on the Ridhi record counts Ridhi's work only.
  assert.ok((await inviteBack({ campaignId: next.id, influencerIds: [both.influencerId], userId: user.id, scope })).ok);
  const bothJoined = await db.campaignCreator.findUniqueOrThrow({ where: { campaignId_influencerId: { campaignId: next.id, influencerId: both.influencerId } } });
  assert.match((await db.activity.findFirstOrThrow({ where: { campaignCreatorId: bothJoined.id, kind: "added_to_campaign" } })).body, /: 1 post delivered, 100% content rate\.$/);
  // Once in, they show as such and cannot be invited twice.
  assert.equal((await inviteBackList(scope, next)).find((row) => row.id === star.influencerId)!.inCampaign, "Approved");
  // Someone who sees only Cotton Print Club cannot list a Ridhi campaign's creators at all.
  assert.deepEqual(await inviteBackList(allowed({ id: user.id, brandId: "cotton-print-club", viewBrand: null }), next), []);
  const again = await inviteBack({ campaignId: next.id, influencerIds: [star.influencerId], userId: user.id, scope });
  assert.ok(again.ok && again.invited === 0 && /already in this campaign/.test(again.skipped[0].reason));

  // Only open campaigns, only inside the person's brand; history from another brand does not count.
  assert.match((await inviteBack({ campaignId: closed.id, influencerIds: [good.influencerId], userId: user.id, scope }) as { error: string }).error, /is finished/);
  const cpcOnly = allowed({ id: user.id, brandId: "cotton-print-club", viewBrand: null });
  assert.deepEqual(await inviteBack({ campaignId: next.id, influencerIds: [good.influencerId], userId: user.id, scope: cpcOnly }), { ok: false, error: "That campaign is not available." });
  const crossBrand = await inviteBack({ campaignId: cpc.id, influencerIds: [good.influencerId], userId: user.id, scope: cpcOnly });
  assert.ok(crossBrand.ok && crossBrand.invited === 0 && crossBrand.skipped[0].name === "A creator", "a Ridhi creator is not named to a Cotton Print Club user");

  // The composer opens on the welcome-back template, or on the usual first message when there is none.
  const templates = [
    { id: "t1", name: "First touch", purpose: "first" },
    { id: "t2", name: "Welcome back", purpose: "welcome_back" },
  ];
  assert.equal(pickTemplate(templates, "welcome_back", "dm")?.id, "t2");
  assert.equal(pickTemplate(templates.slice(0, 1), "welcome_back", "dm")?.id, "t1");
});

test("the tidy-up offers only old work nobody touched, changes exactly what the preview showed, and its undo never undoes anyone's work", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { automationUserId } = await import("@/lib/automation");
  const { tidyCandidates, applyTidyChunk, undoTidyUp, tidyHistory } = await import("@/lib/tidy-up");
  const { figuresFor } = await import("@/lib/performance-stats");
  const { user, campaign } = await makeUserAndCampaign("tidy-camp", ["home decor"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi", status: "active" } });
  const other = await db.user.create({ data: { name: "Other admin", email: "tidy-other@example.com", passwordHash: "x", role: "admin" } });
  const cpc = await db.campaign.create({ data: { name: "tidy-cpc", brandId: "cotton-print-club", brief: "CPC.", nicheKeywords: [], negativeKeywords: [], status: "active" } });
  const shelved = await db.campaign.create({ data: { name: "tidy-archived", brandId: "ridhi", brief: "Old.", nicheKeywords: [], negativeKeywords: [], status: "archived" } });
  const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-TIDY-01", title: "Quilt", stock: 3 } });
  const automation = await automationUserId();
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });
  const status = async (id: string) => (await readCreator(id)).status;
  // On Home: an open link whose next step is due, in the campaign for 60 days.
  const due = (campaignId: string, handle: string, state: string, data: Record<string, unknown> = {}) =>
    makeCreator(campaignId, handle, { status: state, createdAt: ago(60), nextActionDueAt: ago(1), nextAction: "Answer the creator", waitingOn: "team", ...data });
  const line = (campaignCreatorId: string, kind: string, body: string, days: number, extra: Record<string, unknown> = {}) =>
    db.activity.create({ data: { userId: user.id, kind, campaignCreatorId, body, createdAt: ago(days), ...extra } });

  // Untouched, as the import left them: the import's own lines and the daily run are not work on the creator.
  const oldReply = await due(campaign.id, "tidy_reply", "replied");
  await line(oldReply.id, "influencer_created", "Created from the import.", 5);
  await line(oldReply.id, "note", "Imported note: loves linen", 5);
  const automationOnly = await due(campaign.id, "tidy_auto", "negotiating");
  await line(automationOnly.id, "status_change", "Moved by the daily run.", 2, { userId: automation, automated: true });
  const importedRecently = await due(campaign.id, "tidy_imported", "replied", { createdAt: ago(20) });
  // Imported through the Import screen: the lines carry the importing person's name, and still are not work on the creator.
  await line(importedRecently.id, "added_to_campaign", 'Added to campaign "tidy-camp" as Replied by CSV import.', 20);
  await line(importedRecently.id, "influencer_created", "Created by CSV import (row 4).", 20);
  const touchedLongAgo = await due(campaign.id, "tidy_long_ago", "replied");
  await db.message.create({ data: { campaignCreatorId: touchedLongAgo.id, userId: user.id, channel: "dm", direction: "outbound", body: "Hi", sentAt: ago(45) } });
  // Touched: a message, a person's status change, a person's note, a person adding them, a file review.
  const messaged = await due(campaign.id, "tidy_messaged", "replied");
  await db.message.create({ data: { campaignCreatorId: messaged.id, userId: user.id, channel: "dm", direction: "outbound", body: "Hello again", sentAt: ago(5) } });
  const moved = await due(campaign.id, "tidy_moved", "replied");
  await line(moved.id, "status_change", "Status changed by a person.", 3);
  const noted = await due(campaign.id, "tidy_noted", "replied");
  await line(noted.id, "note", "Gift order approved.", 4);
  const addedByPerson = await due(campaign.id, "tidy_added", "replied", { createdAt: ago(20) });
  await line(addedByPerson.id, "added_to_campaign", "Added to campaign.", 20);
  const brandNew = await due(campaign.id, "tidy_new", "replied", { createdAt: ago(5) });
  const notDue = await due(campaign.id, "tidy_notdue", "replied", { nextActionDueAt: new Date(now.getTime() + DAY_MS) });
  const archivedCampaign = await due(shelved.id, "tidy_shelved", "replied");
  const otherBrand = await due(cpc.id, "tidy_cpc", "replied");
  const oldFollow = await due(campaign.id, "tidy_follow", "follow_up_due", { nextAction: "Send follow-up 1" });
  const linkWaiting = await due(campaign.id, "tidy_link_wait", "interested", { nextAction: "Send the product selection link" });
  const linkSent = await due(campaign.id, "tidy_link_sent", "interested", { nextAction: "Waiting for the creator to choose a product", lastContactedAt: ago(40) });
  const oldPosted = await due(campaign.id, "tidy_posted", "content_posted", { nextAction: "Check the post and mark completed" });
  const filesWaiting = await due(campaign.id, "tidy_files", "content_posted", { nextAction: "Review the creator's files" });
  const filesReviewed = await due(campaign.id, "tidy_reviewed", "content_posted", { nextAction: "Check the post and mark completed" });
  await line(filesReviewed.id, "content_reviewed", "Approved the reel.", 1);
  // One shipment sent as two gift orders, neither tracked; and a parcel that has tracking.
  const address = sealAddress({ shipName: "Someone", address1: "1 Elm St", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US", phone: null });
  const oldParcel = await due(campaign.id, "tidy_parcel", "product_shipped", { nextAction: "Waiting for delivery", waitingOn: "creator", nextActionDueAt: ago(30) });
  const parcelA = await db.giftOrder.create({ data: { campaignCreatorId: oldParcel.id, productId: product.id, status: "shipped", shippedAt: ago(40), createdAt: ago(41), ...address } });
  const parcelB = await db.giftOrder.create({ data: { campaignCreatorId: oldParcel.id, productId: product.id, status: "shipped", shippedAt: ago(40), createdAt: ago(40), ...address } });
  const tracked = await due(campaign.id, "tidy_tracked", "product_shipped", { nextAction: "Waiting for delivery" });
  await db.giftOrder.create({ data: { campaignCreatorId: tracked.id, productId: product.id, status: "shipped", shippedAt: ago(40), trackingNumber: "1Z999", ...address } });

  const preview = await tidyCandidates(scope, 30, now);
  const idsOf = (map: typeof preview, key: Parameters<typeof preview.get>[0]) => new Set((map.get(key) ?? []).map((row) => row.id));
  const replies = idsOf(preview, "replies");
  for (const link of [oldReply, automationOnly, importedRecently, touchedLongAgo, otherBrand]) assert.ok(replies.has(link.id), "old and untouched, whatever the import date");
  for (const link of [messaged, moved, noted, addedByPerson, brandNew, notDue, archivedCampaign]) assert.equal(replies.has(link.id), false);
  assert.ok(idsOf(preview, "followups").has(oldFollow.id));
  assert.deepEqual([...idsOf(preview, "selection")].filter((id) => [linkWaiting.id, linkSent.id].includes(id)), [linkWaiting.id], "a link sent and not used is not 'never got the link'");
  assert.ok(idsOf(preview, "posted").has(oldPosted.id) && !idsOf(preview, "posted").has(filesWaiting.id) && !idsOf(preview, "posted").has(filesReviewed.id), "files received or reviewed are real work");
  const parcelRow = preview.get("parcels")!.find((row) => row.id === oldParcel.id)!;
  assert.deepEqual(new Set(parcelRow.giftIds), new Set([parcelA.id, parcelB.id]), "every untracked parcel of the shipment");
  assert.equal(idsOf(preview, "parcels").has(tracked.id), false, "a parcel with tracking is real work");
  assert.equal(idsOf(await tidyCandidates(allowed({ id: user.id, brandId: "ridhi", viewBrand: null }), 30, now), "replies").has(otherBrand.id), false, "inside one brand, only that brand");
  const longer = await tidyCandidates(scope, 60, now);
  assert.ok(idsOf(longer, "replies").has(oldReply.id) && !idsOf(longer, "replies").has(touchedLongAgo.id), "a longer cut-off still offers never-touched work");

  // Only the choices a group offers, the listed cut-offs and small chunks; a refused call opens nothing.
  const base = { scope, userId: user.id, days: 30, tidyUpId: null };
  assert.match((await applyTidyChunk({ ...base, group: "replies", action: "close", ids: [oldReply.id] }, now) as { error: string }).error, /does not fit/);
  assert.match((await applyTidyChunk({ ...base, group: "replies", action: "leave", ids: [oldReply.id] }, now) as { error: string }).error, /does not fit/);
  assert.match((await applyTidyChunk({ ...base, days: 45, group: "replies", action: "park", ids: [oldReply.id] }, now) as { error: string }).error, /how old/);
  assert.match((await applyTidyChunk({ ...base, group: "replies", action: "park", ids: Array.from({ length: 101 }, (_, index) => `id${index}`) }, now) as { error: string }).error, /1 to 100/);
  const nothing = await applyTidyChunk({ ...base, group: "replies", action: "park", ids: [messaged.id] }, now);
  assert.ok(nothing.ok && nothing.tidyUpId === null && nothing.changed === 0, "nothing to change opens no tidy-up");
  assert.equal(await db.tidyUp.count(), 0);

  // A status chunk out of time also hands back what it did not reach, and changes nothing.
  const late = await applyTidyChunk({ ...base, group: "replies", action: "park", ids: [oldReply.id, automationOnly.id] }, now, -1);
  assert.ok(late.ok && late.changed === 0 && late.tidyUpId === null && late.pending.length === 2);
  assert.equal(await status(oldReply.id), "replied");

  // Apply: what the preview showed is parked with its next step, a forged id is skipped, all of it logged.
  const parked = await applyTidyChunk({ ...base, group: "replies", action: "park", ids: [oldReply.id, automationOnly.id, otherBrand.id, messaged.id] }, now);
  assert.ok(parked.ok && parked.tidyUpId);
  if (!parked.ok || !parked.tidyUpId) return;
  assert.deepEqual([parked.changed, parked.skipped, parked.pending], [3, 1, []]);
  let row = await readCreator(oldReply.id);
  assert.deepEqual([row.status, row.nextAction, row.nextActionDueAt], ["on_hold", "On hold: decide when to re-engage", null]);
  assert.equal(await status(messaged.id), "replied", "the messaged creator is untouched");
  assert.match((await db.activity.findFirstOrThrow({ where: { campaignCreatorId: oldReply.id, body: { startsWith: "Tidy-up" } } })).body, /^Tidy-up: status changed from Replied to On hold \(not touched since it was imported\)\.$/);
  const batch = { ...base, tidyUpId: parked.tidyUpId };
  assert.match((await applyTidyChunk({ ...batch, userId: other.id, group: "followups", action: "close", ids: [oldFollow.id] }, now) as { error: string }).error, /closed/);
  assert.ok((await applyTidyChunk({ ...batch, group: "followups", action: "close", ids: [oldFollow.id] }, now)).ok);
  row = await readCreator(oldFollow.id);
  assert.deepEqual([row.status, row.nextAction, row.nextActionDueAt], ["no_reply", null, null]);
  assert.ok((await applyTidyChunk({ ...batch, group: "selection", action: "park", ids: [linkWaiting.id] }, now)).ok);
  // A call out of time hands back what it did not reach.
  const outOfTime = await applyTidyChunk({ ...batch, group: "parcels", action: "delivered", ids: [oldParcel.id] }, now, -1);
  assert.ok(outOfTime.ok && outOfTime.changed === 0 && outOfTime.pending[0] === oldParcel.id);
  assert.equal(await status(oldParcel.id), "product_shipped", "nothing half-done");
  assert.ok((await applyTidyChunk({ ...batch, group: "parcels", action: "delivered", ids: [oldParcel.id] }, now)).ok);
  // Both parcels of the shipment are delivered a week after shipping, but the content is due today at the earliest.
  for (const gift of [parcelA, parcelB]) {
    const after = await db.giftOrder.findUniqueOrThrow({ where: { id: gift.id } });
    assert.deepEqual([after.status, after.deliveredAt?.getTime()], ["delivered", ago(40).getTime() + 7 * DAY_MS]);
  }
  row = await readCreator(oldParcel.id);
  assert.deepEqual([row.status, row.contentDueAt?.getTime()], ["content_expected", now.getTime()], "an assumed delivery never starts a clock that has run out");
  assert.notEqual(row.nextAction, "Waiting for delivery");
  assert.ok((await applyTidyChunk({ ...batch, group: "posted", action: "complete", ids: [oldPosted.id] }, now)).ok);
  assert.equal(await status(oldPosted.id), "completed");
  assert.match((await tidyHistory())[0].summary, /^3 replies parked · 1 follow-ups closed · 1 said-yes parked · 1 parcels marked delivered · 1 posts marked completed$/);
  // Housekeeping is not an event in the reports.
  assert.equal((await figuresFor({ from: ago(1), to: new Date(now.getTime() + DAY_MS) }, { id: campaign.id })).completed, 0);

  // Since then: someone moves one creator on, someone writes to a closed one, the daily run closes the parcel as No content.
  await db.campaignCreator.update({ where: { id: automationOnly.id }, data: { status: "contacted" } });
  await db.message.create({ data: { campaignCreatorId: oldFollow.id, userId: user.id, channel: "dm", direction: "outbound", body: "One more try", sentAt: new Date(Date.now() + 1000) } });
  await db.campaignCreator.update({ where: { id: oldParcel.id }, data: { status: "no_content" } });
  await db.activity.create({ data: { userId: automation, kind: "status_change", campaignCreatorId: oldParcel.id, body: "Status changed from Content expected to No content delivered.", automated: true, createdAt: new Date(Date.now() + 1000) } });

  // Undo keeps to its time budget, puts back only what nobody worked on, and brings back the original due dates.
  assert.deepEqual(await undoTidyUp({ tidyUpId: parked.tidyUpId, userId: user.id }, now, -1), { ok: true, restored: 0, kept: 0, left: 7 });
  assert.deepEqual(await undoTidyUp({ tidyUpId: parked.tidyUpId, userId: user.id }, now), { ok: true, restored: 5, kept: 2, left: 0 });
  row = await readCreator(oldReply.id);
  assert.deepEqual([row.status, row.nextAction, row.nextActionDueAt?.getTime()], ["replied", "Answer the creator", ago(1).getTime()], "exactly as late as before");
  assert.equal(await status(automationOnly.id), "contacted");
  assert.equal(await status(oldFollow.id), "no_reply", "someone wrote to them since: left as it is");
  assert.equal(await status(linkWaiting.id), "interested");
  assert.equal(await status(oldPosted.id), "content_posted");
  for (const gift of [parcelA, parcelB]) assert.deepEqual(Object.values(await db.giftOrder.findUniqueOrThrow({ where: { id: gift.id }, select: { status: true, deliveredAt: true } })), ["shipped", null]);
  row = await readCreator(oldParcel.id);
  assert.deepEqual([row.status, row.contentDueAt, row.nextAction, row.nextActionDueAt?.getTime()], ["product_shipped", null, "Waiting for delivery", ago(30).getTime()], "the automation's No content is undone with it");
  assert.match((await undoTidyUp({ tidyUpId: parked.tidyUpId, userId: user.id }, now) as { error: string }).error, /already undone/);
  assert.equal((await tidyHistory())[0].undone, true);
  // The tidy-up and its undo are not work on a creator: the same choice can be made again.
  const again = await tidyCandidates(scope, 30, now);
  assert.ok(idsOf(again, "replies").has(oldReply.id) && idsOf(again, "parcels").has(oldParcel.id) && !idsOf(again, "replies").has(automationOnly.id));
  assert.equal(await db.campaignCreator.count({ where: { id: { in: [oldReply.id, oldFollow.id, oldParcel.id] } } }), 3, "nothing is ever deleted");
});

test("the Creators table shows each creator's gifts, content, clicks and sales the same way the creator card counts them, inside the brand", async () => {
  const { creatorFiguresFor } = await import("@/lib/creator-figures");
  const { loadCreatorCard } = await import("@/lib/creator-card-data");
  const { campaignNumbers } = await import("@/lib/creator-card");
  const { allowed } = await import("@/lib/brand-scope");

  // The rule itself: Amazon's count wins once it has counted anything; otherwise the numbers typed in; otherwise nothing on file.
  const typed = [{ clicks: 40, salesUsd: 96.5 }, { clicks: null, salesUsd: 10 }];
  assert.deepEqual(campaignNumbers({ clicks: 300, purchases: 12, productSales: 480 }, typed), { clicks: 300, orders: 12, salesUsd: 480, source: "amazon" });
  assert.deepEqual(campaignNumbers({ clicks: 0, purchases: 0, productSales: 0 }, typed), { clicks: 40, orders: null, salesUsd: 106.5, source: "logged" });
  assert.deepEqual(campaignNumbers(undefined, [{ clicks: null, salesUsd: null }]), { clicks: 0, orders: null, salesUsd: 0, source: null });

  const { user, campaign: measured } = await makeUserAndCampaign("figures", ["table linens"]);
  await db.campaign.update({ where: { id: measured.id }, data: { brandId: "figures" } });
  const typedIn = await db.campaign.create({ data: { name: "figures typed", brandId: "figures", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const otherBrand = await db.campaign.create({ data: { name: "figures other brand", brandId: "figures-other", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const product = await db.product.create({ data: { brandId: "figures", sku: "FIG-1", title: "Tablecloth", stock: 5, price: 68 } });
  const unpriced = await db.product.create({ data: { brandId: "figures", sku: "FIG-2", title: "Napkins", stock: 5 } });

  const first = await makeCreator(measured.id, "figures_maya", { status: "completed" });
  const profileId = (await db.socialProfile.findFirstOrThrow({ where: { influencerId: first.influencerId } })).id;
  const second = await db.campaignCreator.create({ data: { campaignId: typedIn.id, influencerId: first.influencerId, status: "content_posted" } });
  const elsewhere = await db.campaignCreator.create({ data: { campaignId: otherBrand.id, influencerId: first.influencerId, status: "completed" } });
  const quiet = await makeCreator(measured.id, "figures_quiet");

  const giftAddress = { shipName: "Jane Example", address1: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "United States" };
  const gift = (campaignCreatorId: string, productId: string, quantity = 1, status: "delivered" | "cancelled" = "delivered") =>
    db.giftOrder.create({ data: { campaignCreatorId, productId, quantity, status, ...giftAddress } });
  await gift(first.id, product.id, 2);
  await gift(first.id, product.id, 1, "cancelled");
  await gift(second.id, unpriced.id);
  await gift(elsewhere.id, product.id, 5);

  let n = 0;
  const post = async (campaignCreatorId: string, numbers: { views?: number; clicks?: number; salesUsd?: number } | null) => {
    const row = await db.post.create({ data: { campaignCreatorId, socialProfileId: profileId, url: `https://www.instagram.com/p/figures${n++}/` } });
    if (numbers) {
      await db.metric.create({ data: { postId: row.id, views: 1, clicks: 1, salesUsd: 1, capturedAt: new Date("2026-10-01T00:00:00Z") } });
      await db.metric.create({ data: { postId: row.id, ...numbers, capturedAt: new Date("2026-10-20T00:00:00Z") } });
    }
  };
  // Typed-in numbers on the measured campaign give way to Amazon's; only the latest reading of each post counts.
  await post(first.id, { views: 10_000, clicks: 999, salesUsd: 999 });
  await post(second.id, { views: 5_000, clicks: 40, salesUsd: 96.5 });
  await post(second.id, null);
  await post(elsewhere.id, { views: 70_000, clicks: 700, salesUsd: 7_000 });

  const link = await db.attributionLink.create({ data: { campaignCreatorId: first.id, url: "https://www.amazon.com/dp/B0FIGURES1?maas=m_fig&ref_=aa_maas", maas: "m_fig", adGroupName: "fig", addedById: user.id } });
  const importRow = await db.reportImport.create({ data: { brandId: "figures", kind: "attribution", fileName: "x", periodStart: new Date("2026-10-01T00:00:00Z"), periodEnd: new Date("2026-10-31T00:00:00Z"), rows: 2, matched: 2, importedById: user.id } });
  for (const day of ["2026-10-10", "2026-10-11"]) {
    await db.attributionStat.create({ data: { linkId: link.id, periodStart: new Date(`${day}T00:00:00Z`), periodEnd: new Date(`${day}T00:00:00Z`), clicks: 150, purchases: 6, unitsSold: 6, productSales: 240, importId: importRow.id } });
  }

  const scope = allowed({ id: user.id, brandId: "figures", viewBrand: null });
  const figures = await creatorFiguresFor([first.influencerId, quiet.influencerId], scope);
  assert.deepEqual(figures.get(first.influencerId), { gifts: 2, giftValueUsd: 136, content: 3, views: 15_000, clicks: 340, orders: 12, salesUsd: 576.5 }, "the other brand's gift, post and sales stay out");
  assert.deepEqual(figures.get(quiet.influencerId), { gifts: 0, giftValueUsd: null, content: 0, views: null, clicks: null, orders: null, salesUsd: null });
  assert.deepEqual(await creatorFiguresFor([], scope), new Map());

  // The card the row opens shows the same totals.
  const card = await loadCreatorCard(first.influencerId, scope);
  assert.ok(card);
  assert.deepEqual([card.stats.gifts, card.stats.giftValueUsd, card.figures.content, card.stats.reach, card.stats.clicks, card.stats.salesUsd], [2, 136, 3, 15_000, 340, 576.5]);
  assert.deepEqual(card.campaigns.map((row) => row.numbers.source).sort(), ["amazon", "logged"]);

  // Someone who may see both brands but picked one in the sidebar: the row and the card count that brand only, alike.
  const { viewed } = await import("@/lib/brand-scope");
  const both = { id: user.id, brandId: null, viewBrand: "figures" };
  const narrowed = await creatorFiguresFor([first.influencerId], viewed(both));
  assert.deepEqual(narrowed.get(first.influencerId), figures.get(first.influencerId));
  const narrowedCard = await loadCreatorCard(first.influencerId, viewed(both));
  assert.equal(narrowedCard?.stats.gifts, 2);
  assert.equal(narrowedCard?.stats.salesUsd, 576.5);
  // With nothing picked, both brands count, in the row and the card.
  const everything = await creatorFiguresFor([first.influencerId], viewed({ ...both, viewBrand: null }));
  const fullCard = await loadCreatorCard(first.influencerId, allowed(both));
  assert.deepEqual([everything.get(first.influencerId)?.gifts, everything.get(first.influencerId)?.salesUsd], [3, 7_576.5]);
  assert.deepEqual([fullCard?.stats.gifts, fullCard?.stats.salesUsd], [3, 7_576.5]);
});

test("the CSV import says so plainly when it is given a zip, an Excel file or a sheet that is not a creator list, instead of reading garbage", async () => {
  const { parseCreatorCsv } = await import("@/lib/csv");

  // A zip (or .xlsx) read as text starts with "PK" and a control character; its bytes must not turn into "column names".
  const zip = parseCreatorCsv("PK\u0003\u0004\u0014\u0000\u0000\u0000\b\u0000cpc_shipments_all.csv���");
  assert.equal(zip.ok, false);
  if (!zip.ok) assert.match(zip.error, /zip or Excel file, not a CSV/);

  // Binary rubbish that is not a zip.
  const binary = parseCreatorCsv(`handle,platform\n${"�".repeat(20)}\u0000`);
  assert.equal(binary.ok, false);
  if (!binary.ok) assert.match(binary.error, /does not look like a text file/);

  // A real sheet that is not a creator list says what this screen is for.
  const shipments = parseCreatorCsv("Name,instagram id,order id,product link,Date\nmaya,https://instagram.com/maya,Maya P,B0TABLE001,19-Sep-26\n");
  assert.equal(shipments.ok, false);
  if (!shipments.ok) assert.match(shipments.error, /Missing required columns: handle, platform.*imports creator lists/);

  // A normal creator list still imports, with or without a byte-order mark.
  for (const prefix of ["", "﻿"]) {
    const fine = parseCreatorCsv(`${prefix}handle,platform,name\nmaya_makes,instagram,Maya\n`);
    assert.ok(fine.ok);
    if (fine.ok) assert.equal(fine.rows.length, 1);
  }
});

test("creator insights count public posts into the last 7 and 30 days and four weeks, and never invent a number a platform did not report", async () => {
  const { summariseActivity } = await import("@/lib/creator-insights");
  const now = new Date("2026-11-05T12:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const post = (days: number, likes: number | null, comments: number | null, views: number | null) => ({ postedAt: ago(days), likes, comments, views, capturedAt: ago(1) });

  assert.equal(summariseActivity([], now), null, "no posts held, no insights");

  const summary = summariseActivity([post(1, 400, 20, 9000), post(6, 200, 10, null), post(8, null, 4, null), post(29, 100, 6, 3000), post(31, 50, 1, null)], now)!;
  assert.deepEqual([summary.days7.posts, summary.days7.likes, summary.days7.comments, summary.days7.views], [2, 600, 30, 9000]);
  assert.deepEqual([summary.days30.posts, summary.days30.likes, summary.days30.comments, summary.days30.views], [4, 700, 40, 12_000], "a post of 31 days ago is outside; a hidden like count adds nothing");
  assert.deepEqual([summary.days30.avgLikes, summary.days30.avgComments, summary.days30.avgViews], [233, 10, 6000], "averages divide by the posts that reported the number");
  assert.deepEqual(summary.weeks.map((week) => week.posts), [2, 1, 0, 0], "weeks run back from now; the 29-day post is in the 30 days but in no week");
  assert.equal(summary.weeks[2].likes, null, "an empty week has no likes figure, not zero");
  assert.equal(summary.postsHeld, 5);
  assert.equal(summary.mayBeIncomplete, false);

  // Nothing reported at all stays null rather than turning into zero.
  const hidden = summariseActivity([post(2, null, null, null)], now)!;
  assert.deepEqual([hidden.days30.posts, hidden.days30.likes, hidden.days30.comments, hidden.days30.views, hidden.days30.avgLikes], [1, null, null, null, null]);

  // The fetch hit its limit and every post is inside the 30 days: there may be more than were read.
  const full = [post(1, 1, 1, null), post(2, 1, 1, null), post(3, 1, 1, null)];
  assert.equal(summariseActivity(full, now, 3)!.mayBeIncomplete, true);
  assert.equal(summariseActivity(full, now, 25)!.mayBeIncomplete, false);
  assert.equal(summariseActivity([...full, post(40, 1, 1, null)], now, 4)!.mayBeIncomplete, false, "an older post shows the 30 days were reached");
});

test("the numbers a creator sends are checked: at least one figure, whole numbers, a US share up to 100, and a real date that is not in the future", async () => {
  const { parseSuppliedInsight } = await import("@/lib/creator-insights");
  const now = new Date("2026-11-05T12:00:00Z");
  const blank = { reach7d: "", reach30d: "", profileViews30d: "", usAudiencePct: "", evidence: "", note: "", asOf: "2026-11-04" };

  const good = parseSuppliedInsight({ ...blank, reach7d: "3,200", reach30d: "12.4k", usAudiencePct: "84%", evidence: " Instagram Insights screenshot ", note: "sent by DM" }, now);
  assert.ok(good.ok);
  if (good.ok) {
    assert.deepEqual([good.value.reach7d, good.value.reach30d, good.value.profileViews30d, good.value.usAudiencePct], [3200, 12_400, null, 84]);
    assert.equal(good.value.evidence, "Instagram Insights screenshot");
    assert.equal(good.value.asOf.toISOString().slice(0, 10), "2026-11-04");
  }

  const error = (input: Partial<typeof blank>) => {
    const result = parseSuppliedInsight({ ...blank, ...input }, now);
    return result.ok ? null : result.error;
  };
  assert.match(error({}) ?? "", /at least one number/);
  assert.match(error({ reach30d: "lots" }) ?? "", /Reached, 30 days: use a whole number/);
  assert.match(error({ reach30d: "-5" }) ?? "", /use a whole number/);
  assert.match(error({ reach30d: "9999999999" }) ?? "", /use a whole number/);
  assert.match(error({ usAudiencePct: "101" }) ?? "", /percent from 0 to 100/);
  assert.match(error({ reach7d: "5", asOf: "" }) ?? "", /date the creator's figures are for/);
  assert.match(error({ reach7d: "5", asOf: "2026-02-31" }) ?? "", /date the creator's figures are for/);
  assert.match(error({ reach7d: "5", asOf: "2026-12-25" }) ?? "", /in the future/);
  assert.equal(error({ reach7d: "0" }), null, "zero is a real figure");

  const long = parseSuppliedInsight({ ...blank, reach7d: "1", evidence: "e".repeat(300), note: "n".repeat(900) }, now);
  assert.ok(long.ok);
  if (long.ok) assert.deepEqual([long.value.evidence?.length, long.value.note?.length], [120, 500]);
});

test("insights: a refresh keeps a profile's public posts once and updates them next time, falls back when Meta refuses the new fields, shows the newest creator-supplied numbers, and stays inside the person's brand", async () => {
  const { refreshPublicPosts } = await import("@/lib/public-posts");
  const { loadProfileInsights } = await import("@/lib/creator-insights-data");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign } = await makeUserAndCampaign("insights", ["home"]);
  const elsewhere = await db.campaign.create({ data: { name: "insights-elsewhere", brandId: "elsewhere", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const scope = allowed({ id: user.id, brandId: "test", viewBrand: null });
  const makeProfile = async (campaignId: string, handle: string, platform: "instagram" | "youtube" = "instagram") => {
    const person = await db.influencer.create({ data: { name: `Person ${handle}`, profiles: { create: { platform, handle } } }, include: { profiles: true } });
    await db.campaignCreator.create({ data: { campaignId, influencerId: person.id } });
    return person.profiles[0];
  };

  // Instagram: five public posts, the reel with its views, a post whose like count is hidden.
  const maya = await makeProfile(campaign.id, "insight_maya");
  graphCalls.length = 0;
  const first = await refreshPublicPosts(maya.id, scope);
  assert.deepEqual(first, { ok: true, message: "Instagram @insight_maya: 5 new and 0 updated posts." });
  assert.ok(graphCalls.some((call) => decodeURIComponent(call).includes("view_count")), "the richer request was sent first");
  const held = await db.profilePost.findMany({ where: { socialProfileId: maya.id }, orderBy: { postedAt: "desc" } });
  assert.equal(held.length, 5);
  assert.deepEqual([held[0].externalId, held[0].kind, held[0].views, held[0].likes, held[0].comments], ["insight_maya-r1", "video", 9000, 400, 20]);
  assert.deepEqual([held[2].kind, held[2].likes, held[2].comments], ["carousel", null, 4], "a hidden like count stays unknown");
  // The same look again changes nothing but the readings.
  await db.profilePost.updateMany({ where: { socialProfileId: maya.id }, data: { likes: 1 } });
  assert.deepEqual(await refreshPublicPosts(maya.id, scope), { ok: true, message: "Instagram @insight_maya: 0 new and 5 updated posts." });
  assert.equal(await db.profilePost.count({ where: { socialProfileId: maya.id } }), 5, "never stored twice");
  assert.equal((await db.profilePost.findFirstOrThrow({ where: { externalId: "insight_maya-r1" } })).likes, 400, "the newer reading replaced the old one");
  assert.ok((await db.socialProfile.findUniqueOrThrow({ where: { id: maya.id } })).lastFetchedAt, "the profile records when it was read");

  // The insights are counted from what is held, newest creator-supplied figures win.
  const noon = new Date();
  const mayaInsights = (await loadProfileInsights([{ id: maya.id, platform: "instagram" }], noon)).get(maya.id)!;
  assert.deepEqual([mayaInsights.activity!.days7.posts, mayaInsights.activity!.days30.posts, mayaInsights.activity!.days30.likes, mayaInsights.activity!.days30.comments, mayaInsights.activity!.days30.views], [2, 4, 700, 40, 12_000]);
  assert.deepEqual(mayaInsights.activity!.weeks.map((week) => week.posts), [2, 1, 1, 0]);
  assert.equal(mayaInsights.supplied, null);
  await db.creatorInsight.create({ data: { socialProfileId: maya.id, addedById: user.id, reach30d: 8000, usAudiencePct: 84, evidence: "screenshot", asOf: new Date("2026-10-20T00:00:00Z") } });
  await db.creatorInsight.create({ data: { socialProfileId: maya.id, addedById: user.id, reach30d: 5000, asOf: new Date("2026-10-01T00:00:00Z") } });
  const supplied = (await loadProfileInsights([{ id: maya.id, platform: "instagram" }], noon)).get(maya.id)!.supplied!;
  assert.deepEqual([supplied.reach30d, supplied.usAudiencePct, supplied.evidence, supplied.addedBy], [8000, 84, "screenshot", "insights admin"], "the figures for the later date win, not the later entry");

  // Meta refusing the richer fields: the same request without them still gives the posts, minus reel views.
  const sam = await makeProfile(campaign.id, "norich_sam");
  graphCalls.length = 0;
  assert.deepEqual(await refreshPublicPosts(sam.id, scope), { ok: true, message: "Instagram @norich_sam: 5 new and 0 updated posts." });
  const samCalls = graphCalls.map((call) => decodeURIComponent(call)).filter((call) => call.includes("norich_sam"));
  assert.deepEqual(samCalls.map((call) => call.includes("view_count")), [true, false], "asked with the new fields, then without");
  const samPosts = await db.profilePost.findMany({ where: { socialProfileId: sam.id } });
  assert.ok(samPosts.every((row) => row.views === null && row.kind === null), "no view counts or types without the new fields");
  assert.equal(samPosts.find((row) => row.externalId === "norich_sam-r1")?.likes, 400, "likes and comments still came through");

  // YouTube: each video with its lifetime numbers; a video whose likes and comments are hidden keeps them unknown.
  const tube = await makeProfile(campaign.id, "channel/UC-many-1", "youtube");
  assert.deepEqual(await refreshPublicPosts(tube.id, scope), { ok: true, message: "YouTube channel/UC-many-1: 3 new and 0 updated posts." });
  const videos = await db.profilePost.findMany({ where: { socialProfileId: tube.id }, orderBy: { postedAt: "desc" } });
  assert.deepEqual(videos.map((row) => [row.externalId, row.kind, row.views, row.likes, row.comments]), [["many1", "video", 10_000, 500, 20], ["many2", "video", 20_000, 1000, 40], ["many3", "video", 1500, null, null]]);

  // Another brand's creator is not reachable, and a platform with no source says so.
  const stranger = await makeProfile(elsewhere.id, "insight_stranger");
  assert.deepEqual(await refreshPublicPosts(stranger.id, scope), { ok: false, error: "That profile is not one you can open." });
  assert.equal(await db.profilePost.count({ where: { socialProfileId: stranger.id } }), 0);
  const tok = await db.influencer.create({ data: { name: "Tok", profiles: { create: { platform: "tiktok", handle: "insight_tok" } } }, include: { profiles: true } });
  await db.campaignCreator.create({ data: { campaignId: campaign.id, influencerId: tok.id } });
  const refused = await refreshPublicPosts(tok.profiles[0].id, scope);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /TikTok public numbers cannot be fetched yet/);
});

test("insights: discovery keeps each new channel's recent uploads with their public numbers, and the extra video call is counted in the quota", async () => {
  const { runDiscovery } = await import("@/lib/discovery");
  // The quota test above used up the day's allowance on purpose; this test needs room.
  await db.discoveryRun.updateMany({ data: { quotaUsed: 0 } });
  const { user, campaign } = await makeUserAndCampaign("insights-discovery", ["damask"]);

  const run = await runDiscovery({ campaignId: campaign.id, source: "youtube", userId: user.id });
  assert.equal(run.added, 2);
  assert.equal(run.quotaUsed, 100 + 1 + 2 * 2, "one search, one channels call, and two calls (uploads, then video numbers) for each of two channels");
  const posts = await db.profilePost.findMany({ where: { socialProfile: { influencer: { campaigns: { some: { campaignId: campaign.id } } } } } });
  assert.equal(posts.length, 2, "each new channel kept its recent upload");
  assert.ok(posts.every((row) => row.externalId === "vid1" && row.kind === "video" && row.views === 10_000 && row.likes === 500 && row.comments === 20));
});

test("an admin deletes only a campaign with no creators, archives one that has them (keeping everything), restores it as Paused, and stays inside the brand", async () => {
  const { deleteEmptyCampaign, setCampaignArchived } = await import("@/lib/campaign-removal");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign: empty } = await makeUserAndCampaign("removal-empty", ["tablecloth"]);
  const admin = { userId: user.id, role: "admin", scope: allowed({ id: user.id, brandId: "test", viewBrand: null }) };

  // A test campaign: discovery was tried twice, nothing was found.
  for (const note of ["Instagram discovery is not configured: META_ACCESS_TOKEN missing.", "Instagram discovery is not configured: META_ACCESS_TOKEN missing."]) {
    await db.discoveryRun.create({ data: { campaignId: empty.id, startedById: user.id, source: "meta_free", query: {}, status: "not_configured", note } });
  }
  const before = await db.activity.count();
  assert.deepEqual(await deleteEmptyCampaign(empty.id, { ...admin, role: "marketer" }), { ok: false, error: "Only an admin can delete a campaign." });
  assert.deepEqual(await deleteEmptyCampaign(empty.id, admin), { ok: true, message: 'Deleted "removal-empty".' });
  assert.equal(await db.campaign.count({ where: { id: empty.id } }), 0);
  assert.equal(await db.discoveryRun.count({ where: { campaignId: empty.id } }), 0, "its discovery tries went with it");
  const logged = await db.activity.findFirstOrThrow({ where: { kind: "campaign_deleted" }, orderBy: { createdAt: "desc" } });
  assert.equal(logged.body, 'Deleted campaign "removal-empty". It had no creators; its 2 discovery tries went with it.');
  assert.equal(await db.activity.count(), before + 1);

  // A campaign with creators is never deleted: archive it instead, and nothing is lost.
  const { campaign: busy } = await makeUserAndCampaign("removal-busy", ["napkins"]);
  const creator = await makeCreator(busy.id, "removal_maya", { status: "product_shipped" });
  const refused = await deleteEmptyCampaign(busy.id, admin);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /has 1 creator in it, so it cannot be deleted\. Archive it instead/);
  assert.equal(await db.campaign.count({ where: { id: busy.id } }), 1);

  // Anyone on the team may archive (11 Dec 2026, Khushi); deleting stays admin only.
  assert.equal((await setCampaignArchived(busy.id, true, { ...admin, role: "marketer" })).ok, true, "a marketer can archive too");
  assert.equal((await setCampaignArchived(busy.id, false, { ...admin, role: "marketer" })).ok, true, "and restore");
  assert.equal((await setCampaignArchived(busy.id, true, admin)).ok, true);
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: busy.id } })).status, "archived");
  assert.equal((await db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id } })).status, "product_shipped", "the creator and their stage are kept");
  assert.deepEqual(await setCampaignArchived(busy.id, true, admin), { ok: true, message: '"removal-busy" is already archived.' });
  assert.equal((await setCampaignArchived(busy.id, false, admin)).ok, true);
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: busy.id } })).status, "paused", "restored as Paused, so nothing restarts by itself");

  // Another brand's campaign does not exist for this admin.
  const elsewhere = await db.campaign.create({ data: { name: "removal-elsewhere", brandId: "elsewhere", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  assert.deepEqual(await deleteEmptyCampaign(elsewhere.id, admin), { ok: false, error: "That campaign is not one you can change." });
  assert.deepEqual(await setCampaignArchived(elsewhere.id, true, admin), { ok: false, error: "That campaign is not one you can change." });
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: elsewhere.id } })).status, "draft");
});

/** Runs `work` with the Creator Marketplace settings in place, then puts the environment back. */
async function withMarketplaceEnv<T>(settings: Record<string, string | undefined>, work: () => Promise<T>): Promise<T> {
  const names = ["META_ACCESS_TOKEN", "IG_BUSINESS_ID", "META_MARKETPLACE_FIELDS", "META_RETRY_BASE_MS"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { META_RETRY_BASE_MS: "1" });
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await work();
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}
const PAGE_TOKEN = "EAAtestPAGEtoken1234567890abcdefXYZ";
const FIELDS = "username,name,biography,followers_count";

test("Creator Marketplace: reads pages with the after cursor, adds new creators as Discovered, and leaves out ids-only results, duplicates, negatives and the do-not-contact list", async () => {
  const { runDiscovery } = await import("@/lib/discovery");
  const { user, campaign } = await makeUserAndCampaign("marketplace-ok", ["table linens"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { negativeKeywords: ["giveaway only"] } });
  await db.suppression.create({ data: { platform: "instagram", handle: "mk_blocked", reason: "asked us to stop" } });
  // Already in an earlier campaign of the same brand ("test"): known. (Only another brand having them would not stop the add.)
  const earlier = await db.campaign.create({ data: { name: "marketplace-ok-earlier", brandId: "test", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const known = await db.influencer.create({ data: { name: "Already here", profiles: { create: { platform: "instagram", handle: "mk_known" } }, campaigns: { create: { campaignId: earlier.id, status: "contacted" } } } });

  marketplace.mode = "ok";
  marketplace.requests.length = 0;
  const summary = await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: FIELDS }, () => runDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id }));

  assert.equal(summary.status, "completed");
  assert.deepEqual([summary.found, summary.added, summary.alreadyKnown, summary.skipped], [4, 1, 2, 2], "maya added; mk_known and maya's second appearance known; mk_blocked (do-not-contact) and mk_noah (negative keyword) skipped");
  const report = summary.report as { pages: number; creatorsSeen: number; withoutUsername: number; sampleIdsWithoutUsername: string[]; fieldsRequested: string[]; moreAvailable: boolean };
  assert.deepEqual([report.pages, report.creatorsSeen, report.withoutUsername, report.sampleIdsWithoutUsername, report.moreAvailable], [2, 6, 1, ["c2"], false]);
  assert.match(summary.note ?? "", /Not filtered by the campaign's keywords/);

  // Two requests, the second with the after cursor; the token only ever in the header.
  const calls = marketplace.requests.filter((call) => call.path.endsWith("/creator_marketplace_creators"));
  assert.equal(calls.length, 2);
  assert.equal(new URLSearchParams(calls[0].query).get("after"), null);
  assert.equal(new URLSearchParams(calls[1].query).get("after"), "AFTER1", "paged with the cursor, not paging.next");
  assert.equal(new URLSearchParams(calls[0].query).get("fields"), "id,username,name,biography,followers_count");
  assert.equal(new URLSearchParams(calls[0].query).get("limit"), "25");
  assert.ok(calls.every((call) => call.path.startsWith("v27.0/1789/") && call.auth === `Bearer ${PAGE_TOKEN}` && !call.query.includes(PAGE_TOKEN) && !/access_token/i.test(call.query)));

  // The new creator went into the normal flow: Discovered, waiting for AI scoring and a person.
  const maya = await db.socialProfile.findUniqueOrThrow({ where: { platform_handle: { platform: "instagram", handle: "mk_maya" } }, include: { influencer: { include: { campaigns: true } } } });
  assert.deepEqual([maya.source, maya.followers, maya.influencer.name, maya.influencer.campaigns[0].status], ["meta_marketplace", 12_000, "Maya Market", "discovered"]);
  assert.equal(await db.socialProfile.count({ where: { handle: { in: ["mk_blocked", "mk_noah"] } } }), 0);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, influencerId: known.id } }), 0, "a known creator is not merged or re-added");
  assert.equal(await db.apiCall.count({ where: { service: "creator_marketplace", ok: true } }) >= 2, true);

  // Without the setting, Meta's documented basic fields are asked for.
  marketplace.requests.length = 0;
  const { campaign: basic } = await makeUserAndCampaign("marketplace-basic", ["table linens"]);
  await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: undefined }, () => runDiscovery({ campaignId: basic.id, source: "meta_marketplace", userId: user.id }));
  assert.equal(new URLSearchParams(marketplace.requests[0].query).get("fields"), "id,username,biography,country,is_account_verified,onboarded_status,badges,category,portfolio_url,profile_picture_url");

  // Asking for ids only: nobody can be added, and the run says so.
  marketplace.requests.length = 0;
  const { campaign: idsOnly } = await makeUserAndCampaign("marketplace-ids", ["table linens"]);
  const bare = await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: "id" }, () => runDiscovery({ campaignId: idsOnly.id, source: "meta_marketplace", userId: user.id }));
  assert.deepEqual([bare.status, bare.found, bare.added], ["completed", 0, 0]);
  assert.equal(new URLSearchParams(marketplace.requests[0].query).get("fields"), "id");
  assert.match(bare.note ?? "", /6 creators came back without a username and were not added/);
});

test("Creator Marketplace filters: kept on the run, sent on every slice as Meta's parameters, and the 'not filtered' note goes", async () => {
  const { startDiscovery, discoverySlice } = await import("@/lib/discovery");
  const { parseMarketplaceFilters } = await import("@/lib/marketplace-filters");
  const { user, campaign } = await makeUserAndCampaign("marketplace-filters", ["table linens"]);
  const parsed = parseMarketplaceFilters({ query: "block print", interests: ["HOME_AND_GARDEN"], minFollowers: 10_000, maxFollowers: 100_000, audienceCountries: ["in"], audienceAgeBuckets: ["25_to_34"] });
  assert.ok(parsed.ok);

  marketplace.mode = "ok";
  marketplace.requests.length = 0;
  const summary = await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: FIELDS }, async () => {
    const first = await startDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id, marketplace: parsed.filters });
    assert.equal(first.done, false);
    // The second slice rebuilds the brief from the stored run, as the job tick does.
    return discoverySlice(first.runId);
  });
  assert.equal(summary.done, true);
  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: summary.runId } });
  assert.deepEqual((run.query as { marketplace?: { interests: string[] } }).marketplace?.interests, ["HOME_AND_GARDEN"]);

  const calls = marketplace.requests.filter((call) => call.path.endsWith("/creator_marketplace_creators"));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const query = new URLSearchParams(call.query);
    assert.equal(query.get("query"), "block print");
    assert.equal(query.get("creator_interests"), '["HOME_AND_GARDEN"]');
    assert.equal(query.get("creator_min_followers"), "10000");
    assert.equal(query.get("creator_max_followers"), "100000");
    assert.equal(query.get("major_audience_countries"), '["IN"]');
    assert.equal(query.get("major_audience_age_bucket"), '["25_to_34"]');
    assert.equal(query.has("access_token"), false);
  }
  assert.doesNotMatch(summary.note ?? "", /Not filtered/);
  assert.match(String((summary.report as { filters?: string }).filters), /Home and garden; keywords "block print"; 10k to 100k followers; audience in IN, aged 25 to 34/);
});

test("Creator Marketplace live search: one page of rows with the cursor, a creator's details from insights, and picked creators go to the Review queue through the normal checks", async () => {
  const { searchMarketplaceOnce, getCreatorInsights, marketplaceCandidate } = await import("@/lib/fetching/adapters/creator-marketplace");
  const { admitPickedCreators } = await import("@/lib/discovery");
  const { emptyMarketplaceFilters } = await import("@/lib/marketplace-filters");
  const caller = { token: PAGE_TOKEN, igUserId: "1789" };

  marketplace.mode = "ok";
  marketplace.requests.length = 0;
  const filters = { ...emptyMarketplaceFilters(), creatorCountries: ["IN"], verifiedOnly: true };
  const page = await withMarketplaceEnv({ META_ACCESS_TOKEN: undefined }, () => searchMarketplaceOnce(caller, filters));
  assert.deepEqual(page.rows.map((row) => row.username), ["mk_maya", "mk_known"]);
  assert.equal(page.withoutUsername, 1);
  assert.equal(page.after, "AFTER1", "the cursor only, never paging.next");
  assert.deepEqual(page.rows[0], { id: "c1", username: "mk_maya", biography: "Table linens and slow living", country: null, verified: null, onboarded: null, badges: [], category: null, portfolioUrl: null, profilePictureUrl: null });
  const sent = new URLSearchParams(marketplace.requests[0].query);
  assert.equal(sent.get("creator_countries"), '["IN"]');
  assert.equal(sent.get("verified_account"), "true");
  assert.match(sent.get("fields") ?? "", /^id,username,biography,country,is_account_verified/);
  assert.equal(marketplace.requests[0].auth, `Bearer ${PAGE_TOKEN}`, "the connection's token, in the header");
  const more = await withMarketplaceEnv({}, () => searchMarketplaceOnce(caller, filters, page.after));
  assert.equal(more.after, null, "no paging.next on the last page");
  assert.equal(new URLSearchParams(marketplace.requests.at(-1)!.query).get("after"), "AFTER1");

  // Details: all three metrics in one call.
  marketplace.requests.length = 0;
  const maya = await withMarketplaceEnv({}, () => getCreatorInsights(caller, "@mk_maya"));
  assert.deepEqual(maya && [maya.username, maya.followers, maya.reach, maya.engagedAccounts, maya.period, maya.country, maya.verified], ["mk_maya", 12_000, 9_000, 700, "this_month", "IN", true]);
  assert.equal(marketplace.requests.length, 1);
  const asked = new URLSearchParams(marketplace.requests[0].query);
  assert.equal(asked.get("username"), "mk_maya");
  assert.equal(asked.get("fields"), "username,biography,country,is_account_verified,category,insights.metrics(total_followers,creator_reach,creator_engaged_accounts)");
  // Meta refuses the combination: followers, then reach and engaged accounts over the last 14 days.
  const strict = await withMarketplaceEnv({}, () => getCreatorInsights(caller, "mk_strict"));
  assert.deepEqual(strict && [strict.followers, strict.reach, strict.engagedAccounts, strict.period], [12_000, 5_400, 800, "last_14_days"]);
  assert.equal(await withMarketplaceEnv({}, () => getCreatorInsights(caller, "mk_ghost")), null);
  // Meta answers but leaves reach out: asked again for the last 14 days only, and the period is not left unsaid.
  marketplace.requests.length = 0;
  const partial = await withMarketplaceEnv({}, () => getCreatorInsights(caller, "mk_partial"));
  assert.deepEqual(partial && [partial.followers, partial.reach, partial.engagedAccounts, partial.period], [15_000, 4_100, 300, "last_14_days"]);
  assert.equal(marketplace.requests.length, 2);
  // One creator returned without the data wrapper is still read.
  const bareOne = await withMarketplaceEnv({}, () => getCreatorInsights(caller, "mk_bare"));
  assert.deepEqual(bareOne && [bareOne.username, bareOne.followers, bareOne.reach], ["mk_bare", 2_000, 900]);

  // Picked creators: added as Discovered with Meta's details; the known one and the do-not-contact one are not added.
  const { user, campaign } = await makeUserAndCampaign("marketplace-pick", ["table linens"]);
  await db.suppression.create({ data: { platform: "instagram", handle: "mk_pick_blocked", reason: "asked us to stop" } });
  const pickEarlier = await db.campaign.create({ data: { name: "marketplace-pick-earlier", brandId: "test", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  await db.influencer.create({ data: { name: "Known pick", profiles: { create: { platform: "instagram", handle: "mk_pick_known" } }, campaigns: { create: { campaignId: pickEarlier.id, status: "contacted" } } } });
  const details = await withMarketplaceEnv({}, () => Promise.all(["mk_pick_new", "mk_pick_known", "mk_pick_blocked"].map((name) => getCreatorInsights(caller, name))));
  const picked = await admitPickedCreators({ campaignId: campaign.id, userId: user.id, candidates: details.map((item) => marketplaceCandidate(item!)), filters, quotaUsed: 3, note: null });
  assert.deepEqual([picked.added, picked.alreadyKnown, picked.skipped], [1, 1, 1]);
  assert.deepEqual(picked.outcomes, { mk_pick_new: "added", mk_pick_known: "known", mk_pick_blocked: "blocked" });
  const profile = await db.socialProfile.findUniqueOrThrow({ where: { platform_handle: { platform: "instagram", handle: "mk_pick_new" } }, include: { influencer: { include: { campaigns: true } } } });
  assert.deepEqual([profile.source, profile.followers, profile.country, profile.influencer.campaigns[0].status, profile.influencer.campaigns[0].discoveryRunId], ["meta_marketplace", 12_000, "IN", "discovered", picked.runId]);
  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: picked.runId } });
  assert.deepEqual([run.status, run.found, run.added, run.quotaUsed, run.cursor], ["completed", 3, 1, 3, null], "a finished run the job tick never picks up");
  assert.match(run.note ?? "", /Picked by hand from a Creator Marketplace search \(creators in IN; verified only\)/);
  assert.equal(JSON.stringify(run).includes(PAGE_TOKEN), false);
});

test("Shared creators (9 Dec 2026): a creator only another brand works with is added to this brand's campaign as they are; only the same brand's earlier campaigns make them known; do-not-contact still blocks", async () => {
  const { admitPickedCreators } = await import("@/lib/discovery");
  const { bareProfile } = await import("@/lib/fetching/adapters/shared");
  const { user, campaign } = await makeUserAndCampaign("shared-creators", ["table linens"]);
  const make = (name: string, brandId: string) => db.campaign.create({ data: { name, brandId, brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const [sameBrandEarlier, otherBrand] = await Promise.all([make("shared-creators-earlier", "test"), make("shared-creators-other-brand", "shared-other")]);
  const person = (handle: string, data: Record<string, unknown> = {}, links: { campaignId: string; status: CreatorStatus }[] = []) =>
    db.influencer.create({ data: { name: `Person ${handle}`, ...data, profiles: { create: { platform: "instagram", handle, followers: 4321 } }, campaigns: { create: links } } });
  const other = await person("sh_other", {}, [{ campaignId: otherBrand.id, status: "contacted" }]);
  await person("sh_same", {}, [{ campaignId: sameBrandEarlier.id, status: "product_shipped" }]);
  const loose = await person("sh_none");
  const blacklisted = await person("sh_blacklisted", {}, [{ campaignId: otherBrand.id, status: "blacklisted" }]);
  await person("sh_dnc_email", { email: "stop@shared.example" }, [{ campaignId: otherBrand.id, status: "contacted" }]);
  await db.suppression.create({ data: { email: "stop@shared.example", reason: "asked us to stop" } });
  await person("sh_binned", { archived: true }, [{ campaignId: otherBrand.id, status: "contacted" }]);
  // One person with two handles: one link, not two.
  const twin = await person("sh_twin_a", {}, [{ campaignId: otherBrand.id, status: "completed" }]);
  await db.socialProfile.create({ data: { influencerId: twin.id, platform: "tiktok", handle: "sh_twin_b" } });

  const people = await db.influencer.count();
  const candidates = [
    ...["sh_other", "sh_same", "sh_none", "sh_blacklisted", "sh_dnc_email", "sh_binned", "sh_twin_a"].map((handle) => bareProfile("meta_marketplace", "instagram", handle)),
    bareProfile("meta_marketplace", "tiktok", "sh_twin_b"),
  ];
  const picked = await admitPickedCreators({ campaignId: campaign.id, userId: user.id, candidates, filters: null, quotaUsed: 0, note: null });
  assert.deepEqual(picked.outcomes, {
    sh_other: "added",
    sh_same: "known",
    sh_none: "added",
    sh_blacklisted: "blocked",
    sh_dnc_email: "blocked",
    sh_binned: "known",
    sh_twin_a: "added",
    "tiktok:sh_twin_b": "added",
  });
  assert.deepEqual([picked.added, picked.alreadyKnown, picked.skipped], [3, 2, 2], "three people attached (the twin once)");
  assert.equal(await db.influencer.count(), people, "nobody is created twice");

  // The other brand's creator is the same person, now also in this campaign as Discovered, with the run noted.
  const link = await db.campaignCreator.findUniqueOrThrow({ where: { campaignId_influencerId: { campaignId: campaign.id, influencerId: other.id } } });
  assert.deepEqual([link.status, link.discoveryRunId], ["discovered", picked.runId]);
  const stillTheirs = await db.campaignCreator.findUniqueOrThrow({ where: { campaignId_influencerId: { campaignId: otherBrand.id, influencerId: other.id } } });
  assert.equal(stillTheirs.status, "contacted", "the other brand's link is untouched");
  assert.equal((await db.socialProfile.findUniqueOrThrow({ where: { platform_handle: { platform: "instagram", handle: "sh_other" } } })).followers, 4321, "the shared profile is not overwritten");
  const activity = await db.activity.findMany({ where: { influencerId: other.id } });
  assert.deepEqual(activity.map((entry) => [entry.kind, entry.campaignCreatorId]), [["added_to_campaign", link.id]], "logged on this campaign only; no 'creator created'");
  assert.ok(!activity.some((entry) => entry.body?.includes("shared-creators-other-brand")), "the other brand's campaign is never named");
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, influencerId: loose.id } }), 1);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, influencerId: twin.id } }), 1);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id, influencerId: blacklisted.id } }), 0);
  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: picked.runId } });
  assert.deepEqual([run.added, run.alreadyKnown, run.skipped], [3, 2, 2]);

  // Picked again: now they are in this campaign, so known; nothing new is written.
  const again = await admitPickedCreators({ campaignId: campaign.id, userId: user.id, candidates: [bareProfile("meta_marketplace", "instagram", "sh_other")], filters: null, quotaUsed: 0, note: null });
  assert.deepEqual([again.added, again.alreadyKnown, again.outcomes.sh_other], [0, 1, "known"]);

  // The Marketplace screen: "in portal" means in this brand; creators only another brand has can be sent.
  const action = readFileSync("src/actions/marketplace-search.ts", "utf8");
  assert.ok(action.includes("where: { campaign: { brandId } }") && action.includes("brandId: checked.brandId"), "row status and the pre-check read this brand's links only");
  const screen = readFileSync("src/components/marketplace-search.tsx", "utf8");
  assert.ok(screen.includes('in_portal: "Already in your campaigns"') && !screen.includes("already in the portal"));
});

test("Shared creators (9 Dec 2026): Add creator never warns about another brand, and the CSV import names the same brand's earlier campaigns only", async () => {
  const page = readFileSync("src/app/(app)/influencers/new/page.tsx", "utf8");
  assert.ok(!/another brand|other team/i.test(page), "no other-brand warning on Add creator");
  assert.ok(page.includes("Already in your campaign") && page.includes("is not in any of your campaigns yet"));
  assert.match(
    page,
    /campaignCreator\.findFirst\(\{ where: \{ influencerId: profile\.influencerId, status: \{ in: \[\.\.\.SEND_BLOCKED_STATUSES\] \} \}/,
    "a creator marked Unsubscribed or Blacklisted in any brand gets the Do not contact pill on Add creator",
  );
  const messages = readFileSync("src/actions/messages.ts", "utf8");
  assert.match(
    messages,
    /campaignCreator\.findFirst\(\{ where: \{ influencerId: creator\.influencerId, status: \{ in: \[\.\.\.SEND_BLOCKED_STATUSES\] \} \}/,
    "no message to a creator who opted out or was blocked in any brand's campaign",
  );
  const preview = readFileSync("src/lib/creator-preview.ts", "utf8");
  assert.ok(!preview.includes('kind: "other"'), "the paste preview treats another brand's creator as new");
  const form = readFileSync("src/components/add-influencer-form.tsx", "utf8");
  assert.ok(!/another brand|that team/i.test(form));

  const { importCreators } = await import("@/lib/creator-import");
  const { allowed } = await import("@/lib/brand-scope");
  const { CREATOR_STATUS_LABELS } = await import("@/lib/status");
  const { user } = await makeUserAndCampaign("shared-import", ["home decor"]);
  const make = (name: string, brandId: string) => db.campaign.create({ data: { name, brandId, brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const [earlier, target, theirs] = await Promise.all([make("Shared import earlier", "shared-a"), make("Shared import new", "shared-a"), make("Shared import theirs", "shared-b")]);
  const shared = await db.influencer.create({
    data: {
      name: "Shared Person",
      profiles: { create: { platform: "instagram", handle: "shared_import" } },
      campaigns: { create: [{ campaignId: earlier.id, status: "contacted" }, { campaignId: theirs.id, status: "completed" }] },
    },
  });
  const onlyTheirs = await db.influencer.create({ data: { name: "Their Person", profiles: { create: { platform: "instagram", handle: "shared_import_theirs" } }, campaigns: { create: { campaignId: theirs.id, status: "completed" } } } });
  const csv = ["handle,platform", "shared_import,instagram", "shared_import_theirs,instagram"].join("\n");
  const report = await importCreators(csv, { userId: user.id, scope: allowed({ id: user.id, brandId: "shared-a", viewBrand: "shared-a" }), fallbackCampaignId: target.id, fileName: "shared.csv" });
  assert.ok(report.ok);
  const notesOf = (handle: string) => report.details.find((row) => row.handle === handle)?.notes.join(" ") ?? "";
  assert.ok(notesOf("shared_import").includes(`Already in your campaign "Shared import earlier" as ${CREATOR_STATUS_LABELS.contacted}.`));
  assert.ok(!JSON.stringify(report).includes("Shared import theirs"), "the other brand's campaign is never named");
  assert.ok(!/another brand|other team/i.test(notesOf("shared_import_theirs")));
  // Both are added to the new campaign all the same.
  assert.equal(await db.campaignCreator.count({ where: { campaignId: target.id, influencerId: { in: [shared.id, onlyTheirs.id] } } }), 2);
});

test("Creator Marketplace: a bad token (190), missing permission, missing settings and Meta's rate limit each stop with a clear message", async () => {
  const { runDiscovery } = await import("@/lib/discovery");
  const { user, campaign } = await makeUserAndCampaign("marketplace-errors", ["table linens"]);
  const run = (settings: Record<string, string | undefined>) => withMarketplaceEnv({ META_MARKETPLACE_FIELDS: FIELDS, ...settings }, () => runDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id }));

  // Settings missing: nothing is sent to Meta.
  marketplace.requests.length = 0;
  const none = await run({ META_ACCESS_TOKEN: "", IG_BUSINESS_ID: "1789" });
  assert.equal(none.status, "not_configured");
  assert.equal(none.note, "Instagram Creator Marketplace is not configured: META_ACCESS_TOKEN is missing.");
  const neither = await run({ META_ACCESS_TOKEN: undefined, IG_BUSINESS_ID: undefined });
  assert.equal(neither.note, "Instagram Creator Marketplace is not configured: META_ACCESS_TOKEN and IG_BUSINESS_ID are missing.");
  assert.equal(marketplace.requests.length, 0);

  // A user token instead of a Page token: Meta's code 190, not retried.
  marketplace.mode = "token";
  marketplace.requests.length = 0;
  const bad = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(bad.status, "failed");
  assert.match(bad.note ?? "", /Meta refused the access token \(code 190\).*not a Page access token/);
  assert.equal(marketplace.requests.length, 1, "a bad token is not asked again");
  const logged = await db.apiCall.findFirstOrThrow({ where: { service: "creator_marketplace", errorCode: 190 }, orderBy: { createdAt: "desc" } });
  assert.deepEqual([logged.ok, logged.status], [false, 400]);

  // Missing permission.
  marketplace.mode = "permission";
  const denied = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(denied.status, "failed");
  assert.match(denied.note ?? "", /does not have permission .*\(code 10\)/);

  // Rate limit once: waited and asked again, and the run completes.
  marketplace.mode = "rate-once";
  marketplace.rateOnceDone = false;
  marketplace.requests.length = 0;
  const recovered = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(recovered.status, "completed");
  assert.equal(marketplace.requests.filter((call) => call.status === 429).length, 1);

  // Rate limit every time: three tries, then the run stops as "quota reached" and keeps nothing half-done.
  marketplace.mode = "rate-always";
  marketplace.requests.length = 0;
  const limited = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(limited.status, "stopped_quota");
  assert.match(limited.note ?? "", /Meta's rate limit was reached/);
  assert.equal(marketplace.requests.length, 3, "three attempts with growing waits");
  assert.equal(limited.quotaUsed, 3, "the run's API calls count every request Meta received");

  // A rate limit sent as HTTP 403 is still a rate limit: retried, then "quota reached", not a permission error.
  marketplace.mode = "rate-403";
  marketplace.requests.length = 0;
  const limited403 = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(limited403.status, "stopped_quota");
  assert.doesNotMatch(limited403.note ?? "", /permission/);
  assert.equal(marketplace.requests.length, 3);

  // Meta asks for a 60-second wait, longer than a slice may take: no early retry, the run stops and says why.
  marketplace.mode = "retry-after-long";
  marketplace.requests.length = 0;
  const later = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(later.status, "stopped_quota");
  assert.equal(marketplace.requests.length, 1);

  // A permission code in Meta's 200-299 range, sent as HTTP 400.
  marketplace.mode = "permission-270";
  const denied270 = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(denied270.status, "failed");
  assert.match(denied270.note ?? "", /does not have permission .*\(code 270\)/);

  // An unreadable "OK" answer counts as a failed request and is asked again.
  marketplace.mode = "bad-json-once";
  marketplace.rateOnceDone = false;
  marketplace.requests.length = 0;
  const unreadable = await run({ META_ACCESS_TOKEN: PAGE_TOKEN });
  assert.equal(unreadable.status, "completed");
  assert.equal(unreadable.quotaUsed, 3, "the unreadable answer, its retry, and page two");
  assert.ok(await db.apiCall.findFirst({ where: { service: "creator_marketplace", ok: false, status: 200, error: { contains: "could not be read" } } }));

  // The time budget holds the whole call, retries included.
  const { metaGraphGet, MetaGraphError } = await import("@/lib/meta-graph");
  marketplace.mode = "slow-503";
  marketplace.requests.length = 0;
  const counter = { attempts: 0 };
  const started = Date.now();
  await assert.rejects(
    withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN }, () => metaGraphGet(PAGE_TOKEN, "1789/creator_marketplace_creators", {}, { service: "creator_marketplace", label: "the list", budgetMs: 500, timeoutMs: 400, counter })),
    (error: unknown) => error instanceof MetaGraphError && error.kind === "server",
  );
  assert.ok(Date.now() - started < 1_000, "no attempt started that the budget could not cover");
  assert.equal(counter.attempts, 1);
  marketplace.mode = "ok";
});

test("Creator Marketplace: the token never appears in logs, stored runs, the request log, activity, field checks or the admin status, even when Meta echoes it back", async () => {
  const { runDiscovery, startDiscovery, discoverySlice } = await import("@/lib/discovery");
  const { checkMarketplaceFields } = await import("@/lib/fetching/adapters/creator-marketplace");
  const { marketplaceStatus } = await import("@/lib/marketplace-status");
  const { user, campaign } = await makeUserAndCampaign("marketplace-secret", ["table linens"]);

  // Between slices the run keeps its cursor: Meta's paging.next (which carries the token) must not be in it.
  marketplace.echoToken = true;
  marketplace.mode = "ok";
  const midway = await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: FIELDS }, async () => {
    const first = await startDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id });
    assert.equal(first.done, false, "a second page is waiting");
    const row = await db.discoveryRun.findUniqueOrThrow({ where: { id: first.runId } });
    await discoverySlice(first.runId);
    return JSON.stringify([first, row]);
  });
  assert.ok(midway.includes("AFTER1"), "the cursor is kept between slices");
  assert.equal(midway.includes(PAGE_TOKEN), false, "no token in the stored run or the summary between slices");
  assert.equal(/access_token=/i.test(midway), false, "no paging.next link kept");

  const printed: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ["log", "error", "warn", "info"] as const) console[name] = (...args: unknown[]) => printed.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  marketplace.echoToken = true;
  let results: unknown[];
  try {
    results = await withMarketplaceEnv({ META_ACCESS_TOKEN: PAGE_TOKEN, META_MARKETPLACE_FIELDS: FIELDS }, async () => {
      marketplace.mode = "ok";
      const good = await runDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id });
      const fields = await checkMarketplaceFields();
      marketplace.mode = "token";
      const bad = await runDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id });
      marketplace.mode = "server-echo";
      const broken = await runDiscovery({ campaignId: campaign.id, source: "meta_marketplace", userId: user.id });
      const status = await marketplaceStatus();
      return [good, fields, bad, broken, status];
    });
  } finally {
    Object.assign(console, original);
    marketplace.echoToken = false;
    marketplace.mode = "ok";
  }

  const [good, fields, bad, broken, status] = results as [{ status: string }, { ok: boolean; fields?: string[] }, { status: string; note: string | null }, { status: string; note: string | null }, { lastError: { message: string } | null; requestsLastHour: number; configured: boolean }];
  assert.equal(good.status, "completed");
  assert.deepEqual(fields, { ok: true, fields: ["biography", "followers_count", "name", "username"], creatorId: "c1" }, "field names only, never values");
  assert.equal(bad.status, "failed");
  assert.match(bad.note ?? "", /code 190/);
  assert.equal(broken.status, "failed");
  assert.equal(status.configured, true);
  assert.ok(status.requestsLastHour > 0);
  assert.ok(status.lastError);

  const stored = JSON.stringify([
    await db.discoveryRun.findMany({ where: { campaignId: campaign.id } }),
    await db.apiCall.findMany(),
    await db.activity.findMany({ where: { body: { contains: "marketplace-secret" } } }),
  ]);
  const everything = [JSON.stringify(results), stored, printed.join("\n")];
  for (const [index, text] of everything.entries()) {
    assert.equal(text.includes(PAGE_TOKEN), false, `token found in ${["the returned results", "the database", "the console"][index]}`);
    assert.equal(/access_token=(?!\[hidden\])/i.test(text), false, `an access_token query string found in ${["the returned results", "the database", "the console"][index]}`);
  }
  assert.match(stored, /\[hidden/, "Meta's echo was replaced, not stored");
  assert.ok(marketplace.requests.every((call) => !call.query.includes(PAGE_TOKEN)), "the token was never put in a URL");
});

test("a creator who confirms their gift sees the thank-you, not a re-render of their spent link; uploads and the Amazon file stay clean too", async () => {
  // Revalidating from a Server Action makes Next.js re-render the caller's own page. On /select/<token> the
  // token is spent the moment the choice is recorded, so that re-render said "This link is no longer active"
  // to every creator who had just confirmed (found 2026-11-12 on the local copy; the order itself was saved).
  const code = readFileSync("src/actions/selection.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.equal(/\brevalidate(Path|Tag)\s*\(/.test(code), false, "the creator's confirm action revalidates nothing");
  assert.equal(/\bredirect\s*\(/.test(code), false, "and sends the creator nowhere");
  assert.match(code, /message: "Thank you! Your choice is in\./, "the thank-you comes back as the action's answer");
  // The same applies to the creator's upload page: a revalidate per finished file re-rendered /upload/<token>
  // each time and used up its 60-views-in-10-minutes allowance mid-upload. The form refreshes once per batch.
  const upload = readFileSync("src/actions/content-upload.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.equal(/\brevalidate(Path|Tag)\s*\(/.test(upload), false, "the creator's upload actions revalidate nothing");
  assert.match(readFileSync("src/app/upload/[token]/upload-form.tsx", "utf8"), /if \(arrived\.size > 0\) router\.refresh\(\);/, "one refresh per batch, not per file");

  // The Amazon file: a phone typed as "+1 ..." must not reach Amazon as "'+1 ..." (the spreadsheet formula guard).
  const { amazonPhoneNumber } = await import("@/lib/gifts");
  const { csvCell } = await import("@/lib/csv-out");
  assert.equal(csvCell(amazonPhoneNumber("+1 512-555-0100")), "1 512-555-0100");
  assert.equal(csvCell(amazonPhoneNumber(" + 44 20 7946 0000")), "44 20 7946 0000");
  assert.equal(csvCell(amazonPhoneNumber("(512) 555-0100")), "(512) 555-0100");
  assert.equal(amazonPhoneNumber(""), null);
  assert.equal(amazonPhoneNumber(null), null);
  assert.match(readFileSync("src/app/(app)/orders/export/route.ts", "utf8"), /AddressPhoneNumber: amazonPhoneNumber\(order\.phone\)/, "the Amazon file uses it");

  // The link is still spent: the same address never answers twice.
  const { recordSelection } = await import("@/lib/selection-flow");
  const { campaign } = await makeUserAndCampaign("thank-you", ["tablecloth"]);
  const product = await db.product.create({ data: { brandId: "test", sku: "T-THANKS", title: "Tablecloth", color: "Sage", amazonUrl: "https://www.amazon.com/dp/B0THANKS01" } });
  const link = await makeCreatorWithLink(campaign.id, "sel_thanks", "token-thank-you", { status: "agreed" });
  assert.equal((await recordSelection("token-thank-you", product.id, usAddress(), "thanks@example.com")).ok, true);
  const spent = await readCreator(link.id);
  assert.equal(spent.selectionToken, null, "the token is dropped once used");
  assert.ok(spent.selectionUsedAt);
  assert.equal((await recordSelection("token-thank-you", product.id, usAddress(), "thanks@example.com")).ok, false, "a second answer is refused");
});

test("Sign out is a plain request to /logout that deletes the session cookie, never a Server Action", () => {
  // On the live site (2026-11-12) the Server Action sign-out left people signed in and crashed the page
  // ("An unexpected response was received from the server"), so nobody could switch accounts.
  const shell = readFileSync("src/components/app-shell.tsx", "utf8");
  assert.match(shell, /<form action=(?:"\/logout"|\{withBase\("\/logout"\)\}) method="post">/, "the account menu posts to /logout (with the /setu prefix on the droplet)");
  assert.doesNotMatch(shell, /action=\{logout\}/, "no Server Action sign-out in the menu");
  const password = readFileSync("src/app/account/password/page.tsx", "utf8");
  assert.match(password, /<form action=(?:"\/logout"|\{withBase\("\/logout"\)\}) method="post">/, "the choose-a-password page can sign out too");
  const route = readFileSync("src/app/logout/route.ts", "utf8");
  assert.match(route, /export async function POST/, "/logout takes the form post");
  assert.match(route, /export async function GET/, "and keeps the GET used by requireUser");
  assert.match(route, /__Secure-\)\?authjs\\.session-token/, "every session cookie form is deleted");
  assert.match(route, /new URL\(origin\)\.host !== host/, "only the portal's own pages may post it");
  assert.match(route, /secure: name\.startsWith\("__Secure-"\)/, "a __Secure- cookie is expired with a Secure Set-Cookie, or the browser ignores it");
  assert.match(readFileSync("src/middleware.ts", "utf8"), /\|logout\|/, "the middleware stays off /logout, so it cannot re-issue the session it is ending");
  assert.doesNotMatch(readFileSync("src/actions/auth.ts", "utf8"), /signOut/, "no sign-out left in the Server Actions");
});

test("Initials and clipped bios never split an emoji or a styled letter (React error 418 on real names)", async () => {
  const { initials } = await import("@/components/avatar");
  const { clip } = await import("@/lib/fetching/adapters/shared");
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const name of ["𝓐𝓷𝓷𝓪 𝓡𝓸𝔂", "𝐀𝐧𝐧𝐚", "🌸 Priya Home", "Ava Patel", "ava", "🌸🌸"]) {
    const out = initials(name);
    assert.doesNotMatch(out, lone, `initials of ${JSON.stringify(name)} must be whole characters`);
  }
  assert.equal(initials("Ava Patel"), "AP");
  assert.equal(initials("𝓐𝓷𝓷𝓪 𝓡𝓸𝔂"), "𝓐𝓡");
  const bio = `${"a".repeat(8)}𝓐𝓷𝓷𝓪`;
  for (let max = 2; max <= bio.length; max++) assert.doesNotMatch(clip(bio, max), lone, `clip at ${max} must not leave half a letter`);
  const shell = readFileSync("src/components/app-shell.tsx", "utf8");
  assert.match(shell, /Array\.from\(part\)\[0\]/, "the account badge takes whole characters too");
});

test("Dark theme: every colour token has a dark value, the theme is set before paint, light by default; the portal is called Creator Setu", async () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  const block = (selector: string) => [...css.matchAll(new RegExp(`${selector.replace(/[[\]()"=]/g, "\$&")}\s*\{([^}]*)\}`, "g"))].map((m) => m[1]).join("\n");
  const names = (text: string) => new Set([...text.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const light = names(block(":root"));
  const dark = names(block(':root[data-theme="dark"]'));
  const missing = [...light].filter((name) => !dark.has(name));
  assert.deepEqual(missing, [], "every light colour token needs a dark value");
  const { THEME_SCRIPT, THEME_KEY } = await import("@/lib/theme");
  assert.ok(THEME_SCRIPT.includes(`localStorage.getItem("${THEME_KEY}")`), "the early script reads the key the switch writes");
  assert.match(THEME_SCRIPT, /"light"/, "anyone who never chose sees light (and so do creators on their gift and upload pages)");
  const layout = readFileSync("src/app/layout.tsx", "utf8");
  assert.match(layout, /<head>\s*<script dangerouslySetInnerHTML=\{\{ __html: THEME_SCRIPT \}\} \/>/, "the theme is applied in <head>, before the page paints");
  assert.match(layout, /data-theme="light" suppressHydrationWarning/);
  const leftovers = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return leftovers(file);
    return /\.(tsx?|js|webmanifest|svg)$/.test(entry.name) && /Creator Growth/.test(readFileSync(file, "utf8")) ? [file] : [];
  });
  assert.deepEqual([...leftovers("src"), ...leftovers("public")], [], "the old name is gone from everything people see");
});

test("product words: {product} gets colour and type; product labels can be told apart", async () => {
  const { productPhrase, productLabel, distinctLabels, fillTemplate } = await import("@/lib/template");
  assert.equal(productPhrase({ title: "Pillow Cover", color: "Aquamarine Blue" }), "our Aquamarine Blue Pillow Cover");
  assert.equal(productPhrase({ title: " Tablecloth ", color: null }), "our Tablecloth");
  assert.equal(productPhrase({ title: "", color: null }), "");
  const ruffle = { title: "Pillow Cover", color: "Aquamarine Blue", size: "20\" x 20\" (Pack of 2)", listingName: "Ridhi Block Print Aquamarine Blue Throw Pillow Cover 20\" x 20\" (Pack of 2) Decorative Cushion Covers with Ruffle for Couch, Sofa, Bed" };
  const plain = { ...ruffle, listingName: "Ridhi Aqua Blue Hand Block Print Throw Pillow Covers 20x20 Inch Set 2" };
  assert.equal(productLabel(plain), 'Aqua Blue Hand Block Print Throw Pillow Covers 20x20 Inch Set 2 · 20" x 20" (Pack of 2)', "brand word dropped, size at the end");
  assert.notEqual(productLabel(ruffle), productLabel(plain), "two pieces of the same colour and size can be told apart");
  assert.ok(!productLabel(ruffle).includes(","), "the keyword tail after the first comma is cut");
  assert.ok(productLabel(ruffle).endsWith('· 20" x 20" (Pack of 2)'), "the size always shows, even when the name is shortened");
  const round = (size: string) => ({ title: "Tablecloth", color: "Amber Marigold", size, listingName: "Ridhi Amber Marigold Block Print Round Tablecloth, Gift" });
  assert.notEqual(productLabel(round('110" (Round)')), productLabel(round('120" (Round)')), "sizes of one print never look the same");
  const twins = distinctLabels([{ label: "Same", sku: "A-1" }, { label: "Same", sku: "A-2" }, { label: "Other", sku: "B-1" }]);
  assert.deepEqual(twins.map((t) => t.label), ["Same · A-1", "Same · A-2", "Other"], "still-identical names get their SKU");
  assert.equal(productLabel({ title: "Napkins", color: "Sage", size: "Set of 4", listingName: null }), "Sage · Napkins · Set of 4");
  const vars = { name: "Maya", handle: "", platform: "Instagram", sender: "Khushi", product: productPhrase(ruffle), brand: "", selection_link: "", upload_link: "", amazon_link: "" };
  assert.equal(fillTemplate("Just following up about gifting you {product}.", vars), "Just following up about gifting you our Aquamarine Blue Pillow Cover.");
});

test("Message window (9 Dec 2026): no Product dropdown, {product} reads naturally without one, Copy & open Instagram and a plain Open Instagram", async () => {
  const { fillTemplate, remainingPlaceholders, withoutProduct } = await import("@/lib/template");
  const vars = { name: "Maya", handle: "maya", platform: "Instagram", sender: "Khushi", product: "", brand: "Ridhi", selection_link: "", upload_link: "", amazon_link: "" };
  const fill = (body: string) => fillTemplate(withoutProduct(body), vars);
  assert.equal(fill("we think {product} would sit well in your home."), "we think a piece from our collection would sit well in your home.");
  assert.equal(fill("Just following up about gifting you {product}."), "Just following up about gifting you a piece from our collection.");
  assert.equal(fill("Thank you so much for creating with our {product}."), "Thank you so much for creating with our pieces.");
  assert.equal(fill("that {product} is right and your {product} arrived"), "that a piece from our collection is right and your piece arrived");
  assert.deepEqual(remainingPlaceholders(fill("Hi {name}, {product} for {brand}")), [], "never a raw placeholder");
  assert.equal(withoutProduct("No product here {name}."), "No product here {name}.", "other placeholders untouched");

  const dialog = readFileSync("src/components/message-button.tsx", "utf8");
  for (const gone of ['id="msg-product', "productsForMessage", "Other (type it)", "cge:last-product"]) assert.ok(!dialog.includes(gone), `${gone} is gone`);
  assert.ok(dialog.includes("fillTemplate(giftProduct ? template.body : withoutProduct(template.body)"), "the creator's chosen product still fills {product}");
  assert.ok(dialog.includes('"Copy & open Instagram"') && />\s*Open Instagram\s*</.test(dialog), "two buttons");
  const open = dialog.slice(dialog.indexOf("function openInstagram()"), dialog.indexOf("if (outcome) {"));
  assert.ok(open.includes("messageUrl(instagram.platform, instagram.handle)") && !open.includes("logOutboundMessage") && !open.includes("execCommand"), "Open Instagram only opens: nothing copied or logged");
  // "<DialogFooter" without ">": since 10 Dec 2026 the footer has a class (it hides while a message is being saved).
  const buttons = dialog.slice(dialog.indexOf("<DialogFooter", dialog.indexOf("msg-body")));
  assert.equal((buttons.match(/variant="action"/g) ?? []).length, 2, "both buttons are pink");
  const messages = readFileSync("src/actions/messages.ts", "utf8");
  assert.ok(!messages.includes("productsForMessage") && !messages.includes("productTypes"), "the server no longer lists products for the window");
});

test("automatic Amazon orders: off by default, only brands with keys an admin switched on, after the hold, within the 24-hour cap, and never twice", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { autoSendApprovedGifts } = await import("@/lib/mcf-auto");
  const { giftReference } = await import("@/lib/gifts");
  const { campaign } = await makeUserAndCampaign("mcfauto", ["home decor"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
  const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-AUTO-01", title: "Tablecloth", stock: 9 } });
  const now = new Date();
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const gift = async (handle: string, approvedAt: Date | null, status: "approved" | "needs_approval" = "approved") => {
    const creator = await makeCreator(campaign.id, handle, { status: "address_collected" });
    return db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status, approvedAt, ...sealAddress({ shipName: "Ava Auto", address1: "1 Elm St", address2: null, city: "Austin", state: "tx", postalCode: "78701", country: "United States", phone: null }) } });
  };
  const sentRefs = () => [...spapi.orders.keys()];
  const before = sentRefs().length;

  // Off by default: an approved gift long past any hold is not touched.
  const old = await gift("auto_old", ago(600));
  assert.deepEqual(await autoSendApprovedGifts(now), { brands: 0, sent: 0, leftForPerson: 0, failed: 0, capped: 0 });
  assert.equal(sentRefs().length, before, "nothing is ordered while the switch is off");

  // Switched on for Ridhi (which has keys in this test) with a 30-minute hold, and room for exactly 3 more today:
  // the cap counts every Ridhi order of the last 24 hours, including the button sends made by the tests above.
  const sentToday = await db.giftOrder.count({ where: { mcfSentAt: { gte: ago(24 * 60) }, campaignCreator: { campaign: { brandId: "ridhi" } } } });
  const cap = sentToday + 3;
  await db.brandSettings.upsert({ where: { brandId: "ridhi" }, update: { mcfAutoSend: true, mcfAutoHoldMinutes: 30, mcfAutoDailyCap: cap }, create: { brandId: "ridhi", mcfAutoSend: true, mcfAutoHoldMinutes: 30, mcfAutoDailyCap: cap } });
  // Cotton Print Club has no keys here: even switched on, nothing of it can go.
  await db.brandSettings.upsert({ where: { brandId: "cotton-print-club" }, update: { mcfAutoSend: true }, create: { brandId: "cotton-print-club", mcfAutoSend: true } });
  const fresh = await gift("auto_fresh", ago(5));
  const waiting = await gift("auto_waiting", ago(400), "needs_approval");
  const second = await gift("auto_second", ago(300));
  const third = await gift("auto_third", ago(200));
  const fourth = await gift("auto_fourth", ago(100));

  const run = await autoSendApprovedGifts(now);
  assert.deepEqual([run.brands, run.sent, run.capped], [1, 3, 1], "one brand, three sent (the cap), one held back by the cap");
  for (const g of [old, second, third]) assert.ok(spapi.orders.has(giftReference(g.id)), "the oldest approvals go first");
  assert.ok(!spapi.orders.has(giftReference(fourth.id)), "over the cap: waits for the next 24 hours");
  assert.ok(!spapi.orders.has(giftReference(fresh.id)), "inside the hold: a person can still catch a mistake");
  assert.ok(!spapi.orders.has(giftReference(waiting.id)), "a gift that still needs a person's approval never goes");
  const placed = await db.giftOrder.findUniqueOrThrow({ where: { id: old.id }, select: { mcfSentAt: true, orderNumber: true } });
  assert.ok(placed.mcfSentAt && placed.orderNumber === giftReference(old.id), "linked like a button send");
  const auto = await db.user.findUniqueOrThrow({ where: { email: "automation@system.invalid" }, select: { id: true } }).catch(() => null);
  if (auto) assert.ok((await db.activity.count({ where: { userId: auto.id } })) > 0, "logged under the Automation account");

  // Running again (every tick) never orders anything twice; the cap still holds.
  const again = await autoSendApprovedGifts(now);
  assert.equal(again.sent, 0);
  assert.equal(sentRefs().length, before + 3);

  // Next day: room again, but Amazon cannot ship (no stock): both waiting gifts wait for a person with the reason.
  const tomorrow = new Date(now.getTime() + 25 * 60 * 60 * 1000);
  spapi.previewUnfulfillable = true;
  const blocked = await autoSendApprovedGifts(tomorrow);
  spapi.previewUnfulfillable = false;
  assert.deepEqual([blocked.sent, blocked.leftForPerson], [0, 2], "the one over yesterday's cap and the one past its hold");
  for (const g of [fourth, fresh]) {
    const note = await db.giftOrder.findUniqueOrThrow({ where: { id: g.id }, select: { mcfSentAt: true, mcfError: true } });
    assert.equal(note.mcfSentAt, null);
    assert.match(note.mcfError ?? "", /Not sent automatically: Amazon says it cannot ship this gift \(InventoryUnavailable\)/);
  }
  // Amazon can ship again: those two stay with a person (never retried by the automation); a new approval goes.
  const newer = await gift("auto_newer", new Date(tomorrow.getTime() - 60 * 60_000));
  const later = await autoSendApprovedGifts(tomorrow);
  assert.equal(later.sent, 1);
  assert.ok(spapi.orders.has(giftReference(newer.id)));
  for (const g of [fourth, fresh]) assert.ok(!spapi.orders.has(giftReference(g.id)), "a gift left for a person is not retried by the automation");

  // Amazon cannot be reached: each tick tries the gift once, and after 3 tries it waits for a person (never a 4th).
  const unreachable = await gift("auto_unreachable", new Date(tomorrow.getTime() - 60 * 60_000));
  spapi.previewDown = true;
  const callsBefore = spapi.previewCalls;
  for (let tick = 1; tick <= 5; tick++) await autoSendApprovedGifts(tomorrow);
  spapi.previewDown = false;
  assert.equal(spapi.previewCalls - callsBefore, 3, "Amazon is asked 3 times, not once a tick for ever");
  const gaveUp = await db.giftOrder.findUniqueOrThrow({ where: { id: unreachable.id }, select: { mcfSentAt: true, mcfError: true, mcfAutoTries: true } });
  assert.equal(gaveUp.mcfAutoTries, 0, "reset, so a person who clears the note gives it 3 fresh tries");
  assert.equal(gaveUp.mcfSentAt, null);
  assert.match(gaveUp.mcfError ?? "", /could not be reached 3 times/);
  assert.equal((await autoSendApprovedGifts(tomorrow)).sent, 0, "Amazon back: the gift still waits for a person");
  assert.ok(!spapi.orders.has(giftReference(unreachable.id)));

  // Switched off again: nothing more goes.
  await db.brandSettings.update({ where: { brandId: "ridhi" }, data: { mcfAutoSend: false } });
  await gift("auto_after_off", ago(600));
  assert.equal((await autoSendApprovedGifts(tomorrow)).sent, 0);

  // Only admins can switch it, and only for a brand with keys.
  const settings = readFileSync("src/actions/settings.ts", "utf8");
  const save = settings.slice(settings.indexOf("export async function saveAutoSend"));
  assert.ok(save.indexOf("requireAdmin()") > 0 && save.indexOf("requireAdmin()") < save.indexOf("brandSettings.upsert"), "admin only");
  assert.match(save, /if \(on && !mcfConfigured\(brandId\)\)/, "cannot be switched on without the brand's keys");
  await db.brandSettings.update({ where: { brandId: "cotton-print-club" }, data: { mcfAutoSend: false } });
});

test("Targets: messages a day per person, gifts a week for the whole brand team (default 100), counted on Home within the brand", async () => {
  const settings = await db.brandSettings.upsert({ where: { brandId: "ridhi" }, update: {}, create: { brandId: "ridhi" } });
  assert.equal(typeof settings.weeklyGiftTarget, "number");
  const { brandTargets } = await import("@/lib/outreach-stats");
  const fresh = (await brandTargets(["cotton-print-club"])).get("cotton-print-club");
  assert.ok(fresh && fresh.weeklyGifts >= 0);
  const action = readFileSync("src/actions/settings.ts", "utf8");
  assert.match(action, /const gifts = Number\(field\(formData, "weeklyGifts"\)\);/);
  assert.match(action, /for \(const value of \[daily, weekly, gifts\]\)/, "the gift target is checked like the others (0 to 1,000)");
  assert.equal((action.match(/weeklyGiftTarget: gifts/g) ?? []).length, 2, "saved on create and on update");
  const home = readFileSync("src/app/(app)/today/page.tsx", "utf8");
  assert.ok(home.includes('db.giftOrder.count({ where: { ...view.gifts, createdAt: { gte: weekStart, lt: now }, status: { not: "cancelled" } } })'), "this week's gifts, inside the brand view, cancelled ones left out");
  assert.match(home, /label="Messages today" value=\{mine\.todayMessages\} of=\{target\.daily > 0 \? target\.daily : undefined\}/, "the daily message target on Home");
  assert.match(home, /label="Gifts this week" value=\{giftsThisWeek\} of=\{giftTarget > 0 \? giftTarget : undefined\}/, "the weekly gift target on Home");
});

test("ERP: an approved gift goes to the ERP server to server (address never in a link), once, only within the brand; the ERP's report-back needs the key", async () => {
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { sendGiftToErp, erpCallerAllowed, giftIdForReference } = await import("@/lib/erp");
  const { giftReference } = await import("@/lib/gifts");
  const received: { auth: string | undefined; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      received.push({ auth: req.headers.authorization, body });
      // Like the ERP on Google Apps Script: the key is in the body, and every answer is HTTP 200 with ok/code.
      if (body.key !== "erp-test-key") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false, code: 401, error: "unauthorized" })); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, reference: body.reference, url: `https://erp.example/#creators?ref=${body.reference}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const saved = { url: process.env.ERP_ORDERS_URL, secret: process.env.ERP_SECRET };
  process.env.ERP_ORDERS_URL = `http://127.0.0.1:${port}/creator-orders`;
  process.env.ERP_SECRET = "erp-test-key";
  try {
    const { user, campaign } = await makeUserAndCampaign("erp", ["home decor"]);
    await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
    const product = await db.product.create({ data: { brandId: "ridhi", sku: "BR-ERP-01", title: "Tablecloth", color: "Ruby Red", size: "60x60", stock: 5 } });
    const creator = await makeCreator(campaign.id, "erp_maya", { status: "address_collected" });
    const gift = await db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status: "approved", approvedAt: new Date(), ...sealAddress({ shipName: "Maya Erp", address1: "12 Pine St", address2: null, city: "Portland", state: "or", postalCode: "97205", country: "United States", phone: "5035550100" }) } });
    const both = allowed({ id: user.id, brandId: null, viewBrand: null });
    const cpcOnly = allowed({ id: user.id, brandId: "cotton-print-club", viewBrand: null });

    assert.deepEqual(await sendGiftToErp(gift.id, cpcOnly, user.id), { ok: false, error: "That gift order is not available." }, "another brand's gift cannot be sent");
    const first = await sendGiftToErp(gift.id, both, user.id);
    assert.ok(first.ok && first.url.endsWith(giftReference(gift.id)) && !first.alreadySent);
    assert.equal(received.length, 1);
    const body = received[0].body as { reference: string; brand: string; shipTo: Record<string, string>; lines: { sku: string; quantity: number }[] };
    assert.equal((received[0].body as { key?: string }).key, "erp-test-key", "the key travels in the body (Apps Script cannot read headers)");
    assert.deepEqual([body.reference, body.brand, body.shipTo.line1, body.shipTo.state, body.shipTo.zip, body.shipTo.country, body.lines[0].sku, body.lines[0].quantity], [giftReference(gift.id), "ridhi", "12 Pine St", "OR", "97205", "US", "BR-ERP-01", 1]);
    assert.ok(!first.ok || !first.url.includes("Pine"), "the address never goes in the link");
    const again = await sendGiftToErp(gift.id, both, user.id);
    assert.ok(again.ok && again.alreadySent);
    assert.equal(received.length, 1, "sending again only reopens it: no second order");

    // A wrong key on our side: plain error, nothing recorded as sent.
    const other = await db.giftOrder.create({ data: { campaignCreatorId: (await makeCreator(campaign.id, "erp_lily", { status: "address_collected" })).id, productId: product.id, status: "approved", approvedAt: new Date(), ...sealAddress({ shipName: "Lily Erp", address1: "1 Elm St", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US", phone: null }) } });
    process.env.ERP_SECRET = "wrong";
    const refused = await sendGiftToErp(other.id, both, user.id);
    assert.deepEqual(refused, { ok: false, error: "The ERP refused Creator Setu's key. ERP_SECRET must be the same on both sides." });
    assert.equal((await db.giftOrder.findUniqueOrThrow({ where: { id: other.id } })).erpSentAt, null);
    process.env.ERP_SECRET = "erp-test-key";
    const waiting = await db.giftOrder.create({ data: { campaignCreatorId: (await makeCreator(campaign.id, "erp_june", { status: "address_collected" })).id, productId: product.id, status: "needs_approval", ...sealAddress({ shipName: "June", address1: "2 Oak", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US", phone: null }) } });
    assert.equal((await sendGiftToErp(waiting.id, both, user.id)).ok, false, "a gift still waiting for approval never goes");

    // The report-back: only with the key, and references map back to the gift.
    assert.equal(erpCallerAllowed(new Request("http://x", { headers: { authorization: "Bearer erp-test-key" } })), true);
    assert.equal(erpCallerAllowed(new Request("http://x", { headers: { authorization: "Bearer nope" } })), false);
    assert.equal(erpCallerAllowed(new Request("http://x")), false);
    assert.equal(await giftIdForReference(giftReference(gift.id)), gift.id);
    assert.equal(await giftIdForReference("CGE-NOTREAL"), null);
    const route = readFileSync("src/app/api/erp/orders/[reference]/route.ts", "utf8");
    assert.ok(route.indexOf("erpCallerAllowed(request)") < route.indexOf("await giftIdForReference("), "the key is checked before anything is read");
    assert.match(route, /applyTracking\(giftId, update, await automationUserId\(\)\)/, "shipped and delivered move the creator on like a tracking file");
    assert.match(readFileSync("src/middleware.ts", "utf8"), /\|api\/erp\|/, "the ERP's server is not sent to the sign-in page");
  } finally {
    process.env.ERP_ORDERS_URL = saved.url;
    process.env.ERP_SECRET = saved.secret;
    server.close();
  }
});

test("Instagram: when Meta refuses to name a post's author, the post still waits in the review queue, and the run says why", async () => {
  const { runDiscovery } = await import("@/lib/discovery");
  await db.hashtag.deleteMany();
  const { user, campaign } = await makeUserAndCampaign("meta-refused", ["block print"]);
  oembedRefuses = true;
  try {
    const summary = await runDiscovery({ campaignId: campaign.id, source: "meta_free", userId: user.id });
    assert.equal(summary.status, "completed");
    assert.equal(summary.added, 0, "nobody can be added without a handle");
    const report = summary.report as { oembed: { calls: number; failed: number; lastError?: string }; pending: unknown[] };
    assert.equal(report.oembed.failed, report.oembed.calls, "every author lookup was refused");
    assert.equal(report.pending.length, report.oembed.calls, "every refused post waits for a reviewer instead of disappearing");
    assert.match(report.oembed.lastError ?? "", /oEmbed Read/);
    assert.match(summary.note ?? "", /Meta refused to name the author for \d+: .*oEmbed Read.*are waiting in the review queue for a handle/);
  } finally {
    oembedRefuses = false;
  }
});

test("Celebrations: hearts once a day at the first open, screen confetti and 'Wohooo!' once a day when every quest is done; never in the way, off with reduced motion", async () => {
  const rachna = readFileSync("src/components/rachna/rachna.tsx", "utf8");
  const css = readFileSync("src/app/globals.css", "utf8");
  const { MILESTONES } = await import("@/lib/rachna");
  assert.match(MILESTONES.dayCleared().text, /^Wohooo! Day cleared/);
  assert.match(rachna, /storageKey\(userId, "hearts"\)[\s\S]{0,120}if \(store\.get\(key\) !== today\)/, "hearts at most once a day per person");
  assert.match(rachna, /storageKey\(userId, `celebrated:\$\{day\}`\)[\s\S]{0,80}if \(store\.get\(key\) !== "1"\)/, "screen confetti at most once a day per person");
  assert.match(rachna, /className="celebrate-confetti pointer-events-none fixed inset-0/, "confetti never blocks a click");
  assert.match(rachna, /className="celebrate-hearts pointer-events-none fixed inset-0/, "hearts never block a click");
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*\.celebrate-confetti,\s*\.celebrate-hearts \{\s*display: none;/, "nothing moves for someone who asked for reduced motion");
  assert.match(readFileSync("src/components/app-shell.tsx", "utf8"), /<RachnaCelebrations \/>/);
});

test("Instagram: a post that two discovery runs both returned is listed once, and naming or skipping it clears it from every run", async () => {
  const { runDiscovery, pendingPosts, attributePost, dismissPost } = await import("@/lib/discovery");
  await db.hashtag.deleteMany();
  const { user, campaign } = await makeUserAndCampaign("meta-twice", ["block print"]);
  oembedRefuses = true;
  try {
    const first = await runDiscovery({ campaignId: campaign.id, source: "meta_free", userId: user.id });
    const second = await runDiscovery({ campaignId: campaign.id, source: "meta_free", userId: user.id });
    assert.notEqual(first.runId, second.runId);
    const waiting = await pendingPosts(campaign.id);
    assert.equal(new Set(waiting.map((item) => item.post.permalink)).size, waiting.length, "each post is listed once, however many runs returned it");
    assert.ok(waiting.length >= 1);
    assert.ok(waiting.every((item) => item.runId === second.runId), "shown from the newest run");
    const [one, two] = waiting;
    await dismissPost({ runId: one.runId, permalink: one.post.permalink });
    assert.ok(!(await pendingPosts(campaign.id)).some((item) => item.post.permalink === one.post.permalink), "a skipped post does not come back from the older run");
    if (two) {
      await attributePost({ runId: two.runId, permalink: two.post.permalink, handle: "twice_handle", userId: user.id, userName: "Tester" });
      assert.ok(!(await pendingPosts(campaign.id)).some((item) => item.post.permalink === two.post.permalink), "a named post does not come back from the older run");
    }
  } finally {
    oembedRefuses = false;
  }
});

test("Loading screens sit only above list pages: a loading.tsx above a record page would turn another brand's 404 into a 200", () => {
  const dirs = ["src/app/(app)", "src/app/(app)/influencers", "src/app/(app)/campaigns", "src/app/select", "src/app/upload"];
  for (const dir of dirs) assert.equal(existsSync(path.join(dir, "loading.tsx")), false, `${dir}/loading.tsx would wrap pages that answer 404 for another brand's record`);
  for (const dir of ["today", "orders", "content", "reports"]) assert.equal(existsSync(path.join("src/app/(app)", dir, "loading.tsx")), true, `${dir} keeps its loading screen`);
  for (const dir of ["today", "orders", "content", "reports"]) {
    const files = readdirSync(path.join("src/app/(app)", dir), { recursive: true }).map(String).filter((name) => name.endsWith(".tsx") && name !== "loading.tsx");
    for (const name of files) assert.doesNotMatch(readFileSync(path.join("src/app/(app)", dir, name), "utf8"), /notFound\(\)/, `${dir}/${name} must not use notFound() under a loading screen`);
  }
});

test("The legal pages stay public and say we do not delete: Meta's reviewer opens them without signing in, and they must not promise deletion", () => {
  const auth = readFileSync("src/auth.config.ts", "utf8");
  for (const route of ["/privacy", "/terms", "/data-deletion"]) assert.ok(auth.includes(`"${route}"`), `${route} must be reachable without signing in`);
  const deletion = readFileSync("src/app/(legal)/data-deletion/page.tsx", "utf8");
  assert.match(deletion, /do not delete the record/i);
  assert.match(deletion, /do-not-contact/i);
  assert.doesNotMatch(readFileSync("src/app/(legal)/privacy/page.tsx", "utf8"), /Neon/, "the privacy page must name the live database provider, which is Supabase");
});

test("A gift typed in by hand from a creator's message goes through the same checks, encryption, approval and one-gift limit as the link", async () => {
  const { recordSelection, saveGiftChoice } = await import("@/lib/selection-flow");
  const { user, campaign } = await makeUserAndCampaign("hand-entry", ["home decor"]);
  const amazonUrl = "https://www.amazon.com/dp/B0HANDHAND";
  const inStock = await db.product.create({ data: { brandId: "test", sku: "H-IN", title: "Tablecloth", color: "Green", stock: 9, amazonUrl } });
  const otherBrand = await db.product.create({ data: { brandId: "another", sku: "H-OTHER", title: "Napkin", stock: 9, amazonUrl } });
  const load = (id: string) =>
    db.campaignCreator.findUniqueOrThrow({
      where: { id },
      select: { id: true, influencerId: true, status: true, collaborationType: true, approvedFee: true, selectionSentAt: true, campaign: { select: { id: true, brandId: true, giftArticles: true } } },
    });
  const by = { actor: user.id, by: { name: user.name } };

  // Another brand's product is refused, and nothing is written.
  const us = await makeCreatorWithLink(campaign.id, "hand_us", "token-hand-us");
  assert.equal((await saveGiftChoice(await load(us.id), [{ productId: otherBrand.id, quantity: 1 }], usAddress(), by)).ok, false);
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: us.id } }), 0);

  // A US gift is saved encrypted, credited to the person, keeps the typed email, spends the link, and waits for item approval.
  const ok = await saveGiftChoice(await load(us.id), [{ productId: inStock.id, quantity: 1 }], usAddress(), by, new Date(), "hand@example.com");
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.approved, false);
  const order = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: us.id } });
  assert.equal(order.status, "needs_approval");
  assert.deepEqual([order.approvedById, order.approvedAt, order.approvalNote], [null, null, null], "typing it in is not the approval any more");
  assert.equal(order.contactEmail, "hand@example.com");
  assert.ok(order.address1.startsWith("enc:v1:") && order.shipName.startsWith("enc:v1:"), "the address is stored encrypted");
  const now = await readCreator(us.id);
  assert.equal(now.status, "address_collected");
  assert.equal(now.selectionToken, null, "the link is spent, so the creator cannot add a second gift");
  const logged = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: us.id, kind: "status_change" }, orderBy: { createdAt: "desc" } });
  assert.match(logged.body, /entered the gift by hand from the creator's message/);
  assert.equal(logged.automated, false);
  assert.equal(logged.userId, user.id);
  assert.equal((await recordSelection("token-hand-us", inStock.id, usAddress(), "hand@example.com")).ok, false, "the old link no longer works");

  // No automatic rules any more (28 Nov 2026): a gift outside the US typed in by hand also waits for a
  // person to approve its items, and the note says so instead of naming rules.
  const abroad = await makeCreatorWithLink(campaign.id, "hand_abroad", "token-hand-abroad");
  const foreign = await saveGiftChoice(await load(abroad.id), [{ productId: inStock.id, quantity: 1 }], usAddress({ country: "Canada" }), by);
  assert.equal(foreign.ok && foreign.approved, false);
  const foreignOrder = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: abroad.id } });
  assert.deepEqual([foreignOrder.status, foreignOrder.approvedById, foreignOrder.approvalNote, foreignOrder.contactEmail], ["needs_approval", null, null, null]);
  const foreignNote = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: abroad.id, kind: "note" }, orderBy: { createdAt: "desc" } });
  assert.equal(foreignNote.body, "Gift order waiting for a person to approve its item in Gifts.");
  // On the creator's own link it waits for a person the same way.
  const linkAbroad = await makeCreatorWithLink(campaign.id, "link_abroad", "token-link-abroad");
  const viaLink = await recordSelection("token-link-abroad", inStock.id, usAddress({ country: "Canada" }), "link-abroad@example.com");
  assert.equal(viaLink.ok && viaLink.approved, false);
  assert.equal((await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: linkAbroad.id } })).status, "needs_approval");

  // A creator with no link yet can still have their gift entered by hand.
  const noLink = await makeCreator(campaign.id, "hand_nolink", { status: "agreed" });
  assert.equal((await saveGiftChoice(await load(noLink.id), [{ productId: inStock.id, quantity: 1 }], usAddress(), by)).ok, true);

  // Two writers for one creator (the creator on the link while a person types the DM in): both read
  // "no gift yet" before either writes. The second is stopped inside the write, so one gift exists.
  const raced = await makeCreatorWithLink(campaign.id, "hand_race", "token-hand-race");
  const seenByBoth = await load(raced.id);
  assert.equal((await saveGiftChoice(seenByBoth, [{ productId: inStock.id, quantity: 1 }], usAddress(), by)).ok, true);
  const second = await saveGiftChoice(seenByBoth, [{ productId: inStock.id, quantity: 1 }], usAddress({ address1: "9 Other Rd" }), { actor: user.id, by: null });
  assert.equal(second.ok, false, "the second writer is refused");
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: raced.id } }), 1, "exactly one gift");
  assert.equal(await db.activity.count({ where: { campaignCreatorId: raced.id, kind: "status_change" } }), 1, "and the refused write left nothing behind");
  // A person can enter as many gifts as the team wants (11 Dec 2026, Khushi); only the link stops at one.
  const another = await saveGiftChoice(await load(raced.id), [{ productId: inStock.id, quantity: 2 }], usAddress({ address1: "5 Second Gift Rd" }), by);
  assert.equal(another.ok, true, "a second gift entered by hand is saved");
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: raced.id } }), 2, "the creator now has two gifts");

  // The action itself: signed in, brand-scoped, and checked before anything is written.
  const action = readFileSync("src/actions/gift-entry.ts", "utf8");
  const loader = action.slice(action.indexOf("async function loadGiftable"), action.indexOf("export async function productsForGift"));
  assert.ok(loader.indexOf("requireUser()") > 0 && loader.indexOf("allowed(user).creators") > loader.indexOf("requireUser()"), "only a creator in this person's brand");
  for (const check of ["influencer.archived", 'campaign.status === "archived"', "TERMINAL_STATUSES.has", "loadSuppressions"]) assert.ok(loader.includes(check), `refuses when ${check}`);
  assert.ok(!loader.includes("giftOrders.length > 0"), "a creator who already has a gift can get another (11 Dec 2026)");
  const enter = action.slice(action.indexOf("export async function enterGiftByHand"));
  assert.ok(enter.indexOf('field(formData, "confirm") !== "yes"') < enter.indexOf("loadGiftable("), "the person confirms the creator sent the details");
  assert.ok(enter.indexOf("loadGiftable(") < enter.indexOf("saveGiftChoice("), "every check runs before the gift is saved");
  const listing = action.slice(action.indexOf("export async function productsForGift"), action.indexOf("async function loadOpenCampaign"));
  assert.ok(listing.indexOf("loadGiftable(") > 0 && listing.indexOf("loadGiftable(") < listing.indexOf("giftProductsOf("), "products are only listed for a creator this person may gift");
  assert.ok(action.slice(action.indexOf("async function giftProductsOf")).includes("giftableProductsWhere(campaign)"), "and only what the campaign offers");
});

test("Gift a creator from the Gifts page: checks the campaign and the product before writing, finds the creator by handle, then takes the same gift path", () => {
  const action = readFileSync("src/actions/gift-entry.ts", "utf8");
  const fn = action.slice(action.indexOf("export async function giftNewCreator"));
  const at = (text: string) => {
    const index = fn.indexOf(text);
    assert.ok(index > 0, `giftNewCreator uses ${text}`);
    return index;
  };
  // The person confirms, then the campaign must be one of their brand and not archived.
  assert.ok(at('field(formData, "confirm") !== "yes"') < at("loadOpenCampaign("));
  const opener = action.slice(action.indexOf("async function loadOpenCampaign"), action.indexOf("export async function productsForCampaign"));
  assert.ok(opener.includes("requireUser()") && opener.includes("allowed(user).campaigns") && opener.includes('status: { not: "archived" }'), "only an open campaign of this person's brand");
  // The address and the product are checked before any creator row is written.
  assert.ok(at('"Fill in the name and the full shipping address."') < at("db.$transaction("));
  assert.ok(at("giftableProductsWhere(campaign)") < at("db.$transaction("));
  // One creator per handle: an existing profile is reused, never duplicated.
  assert.ok(at("tx.socialProfile.findUnique({ where: { platform_handle: { platform, handle } }") < at("tx.influencer.create("));
  // Then exactly the hand-entry path: every loadGiftable check (do-not-contact, archived, one gift), then saveGiftChoice.
  assert.ok(at("loadGiftable(campaignCreatorId)") < at("saveGiftChoice("));
  const products = action.slice(action.indexOf("export async function productsForCampaign"));
  assert.ok(products.indexOf("loadOpenCampaign(") < products.indexOf("giftProductsOf("), "products are listed only for a campaign this person may gift from");
  // The button sits on the Gifts page and offers only open campaigns of the brands in view.
  const page = readFileSync("src/app/(app)/orders/page.tsx", "utf8");
  assert.ok(page.includes("<GiftCreatorButton") && page.includes('db.campaign.findMany({ where: { ...view.campaigns, status: { not: "archived" } }'));
});

test("US states are always two letters for the ERP and Amazon: names become codes, an unknown state is refused, and older gifts are converted when sent", async () => {
  const { usStateCode, US_STATES } = await import("@/lib/us-states");
  const { saveGiftChoice } = await import("@/lib/selection-flow");
  const { openAddress } = await import("@/lib/address-crypto");
  for (const [raw, code] of [["Florida", "FL"], ["florida", "FL"], ["FL", "FL"], ["fl", "FL"], ["New York", "NY"], ["district of columbia", "DC"], ["Washington DC", "DC"], ["Washington", "WA"]] as const) {
    assert.equal(usStateCode(raw), code, `${raw} -> ${code}`);
  }
  for (const bad of ["Fla.", "Floridaa", "", "Ontario"]) assert.equal(usStateCode(bad), null, `${bad} is not a US state`);
  assert.ok(US_STATES.every(([code]) => /^[A-Z]{2}$/.test(code)), "every code is two capital letters");

  const { user, campaign } = await makeUserAndCampaign("us-states", ["home decor"]);
  const product = await db.product.create({ data: { brandId: "test", sku: "US-STATE-1", title: "Tablecloth", color: "Blue", stock: 5, amazonUrl: "https://www.amazon.com/dp/B0STATESTS" } });
  const load = (id: string) =>
    db.campaignCreator.findUniqueOrThrow({
      where: { id },
      select: { id: true, influencerId: true, status: true, collaborationType: true, approvedFee: true, selectionSentAt: true, campaign: { select: { id: true, brandId: true, giftArticles: true } } },
    });
  const by = { actor: user.id, by: { name: user.name } };

  // Typed as a name, stored as the code.
  const named = await makeCreatorWithLink(campaign.id, "state_named", "token-state-named");
  assert.equal((await saveGiftChoice(await load(named.id), [{ productId: product.id, quantity: 1 }], usAddress({ state: "Florida" }), by)).ok, true);
  const order = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: named.id } });
  assert.equal(openAddress(order).state, "FL");

  // Not a US state: refused, nothing written.
  const wrong = await makeCreatorWithLink(campaign.id, "state_wrong", "token-state-wrong");
  const refused = await saveGiftChoice(await load(wrong.id), [{ productId: product.id, quantity: 1 }], usAddress({ state: "Fla." }), by);
  assert.equal(refused.ok, false);
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: wrong.id } }), 0);

  // Outside the US the region stays as typed.
  const abroad = await makeCreatorWithLink(campaign.id, "state_abroad", "token-state-abroad");
  assert.equal((await saveGiftChoice(await load(abroad.id), [{ productId: product.id, quantity: 1 }], usAddress({ country: "Canada", state: "Ontario" }), by)).ok, true);
  assert.equal(openAddress(await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: abroad.id } })).state, "Ontario");

  // Gifts saved before this change may hold "Florida": every way out sends the two letters.
  for (const file of ["src/lib/erp.ts", "src/app/(app)/orders/export/route.ts"]) {
    assert.ok(readFileSync(file, "utf8").includes("usStateCode("), `${file} converts the state to its code`);
  }
  // Both forms offer US states as a list of codes.
  for (const file of ["src/components/gift-entry.tsx", "src/app/select/[token]/selection-form.tsx"]) {
    assert.ok(/US_STATES\.map\(\(\[code, name\]\)/.test(readFileSync(file, "utf8")), `${file} lists the US states`);
  }
});

test("The gift forms take an ASIN: it picks from the campaign's own offered products only, and says so when there is no match", () => {
  const action = readFileSync("src/actions/gift-entry.ts", "utf8");
  const listing = action.slice(action.indexOf("async function giftProductsOf"), action.indexOf("export async function productsForGift"));
  assert.ok(listing.includes("giftableProductsWhere(campaign)") && listing.includes("asin: true"), "the ASIN travels with the campaign's offered products");
  const form = readFileSync("src/components/gift-entry.tsx", "utf8");
  // Since 19 Nov the ASIN box is Amazon's "Search by title, SKU or ASIN" under "Add items".
  assert.ok(form.includes('placeholder="Search by title, SKU or ASIN"'), "there is a search box that takes an ASIN");
  assert.ok(/function search\(products: GiftProductOption\[\], text: string\)/.test(form) && form.includes("product.asin"), "the ASIN is looked up in the products already offered, not anywhere else");
  assert.ok(form.includes("Nothing offered in this campaign matches. Check the ASIN or SKU"), "a wrong ASIN is said plainly");
});

test("A gift can hold several products with units, like Amazon's MCF page: every approved product goes to the ERP and the Amazon file, and a person approves it in their name", async () => {
  const { saveGiftChoice, MAX_UNITS } = await import("@/lib/selection-flow");
  const { decideGiftItems, SENT_LINES } = await import("@/lib/gift-flow");
  const { user, campaign } = await makeUserAndCampaign("multi-line", ["home decor"]);
  const amazonUrl = "https://www.amazon.com/dp/B0MULTILNE";
  const cloth = await db.product.create({ data: { brandId: "test", sku: "ML-CLOTH", asin: "B0MLCLOTH1", title: "Tablecloth", color: "Sage", stock: 9, amazonUrl, price: 60 } });
  const napkins = await db.product.create({ data: { brandId: "test", sku: "ML-NAP", title: "Napkins", color: "Sage", stock: 9, amazonUrl, price: 25 } });
  const otherBrand = await db.product.create({ data: { brandId: "another", sku: "ML-OTHER", title: "Napkins", stock: 9, amazonUrl } });
  const load = (id: string) =>
    db.campaignCreator.findUniqueOrThrow({
      where: { id },
      select: { id: true, influencerId: true, status: true, collaborationType: true, approvedFee: true, selectionSentAt: true, campaign: { select: { id: true, brandId: true, giftArticles: true } } },
    });
  const by = { actor: user.id, by: { name: user.name } };

  // Refused, nothing written: another brand's product, no product at all, too many units.
  const refused = await makeCreatorWithLink(campaign.id, "ml_refused", "token-ml-refused");
  for (const items of [[{ productId: cloth.id, quantity: 1 }, { productId: otherBrand.id, quantity: 1 }], [], [{ productId: cloth.id, quantity: MAX_UNITS + 1 }], [{ productId: cloth.id, quantity: 0 }], [{ productId: cloth.id, quantity: 1.5 }]]) {
    assert.equal((await saveGiftChoice(await load(refused.id), items, usAddress(), by)).ok, false, JSON.stringify(items));
  }
  assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: refused.id } }), 0);

  // Two products, three napkin sets: one gift, two lines in order, line 1 mirrored on the gift.
  // Saved waiting for a person; once they approve every item, it is approved in their name.
  const multi = await makeCreatorWithLink(campaign.id, "ml_multi", "token-ml-multi");
  const saved = await saveGiftChoice(await load(multi.id), [{ productId: cloth.id, quantity: 1 }, { productId: napkins.id, quantity: 2 }, { productId: napkins.id, quantity: 1 }], usAddress(), by);
  assert.equal(saved.ok && saved.approved, false);
  const waiting = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: multi.id }, include: { lines: { orderBy: { position: "asc" } } } });
  assert.deepEqual([waiting.status, waiting.approvedById], ["needs_approval", null]);
  assert.equal(await db.activity.count({ where: { campaignCreatorId: multi.id, body: "Gift order waiting for a person to approve its 2 items in Gifts." } }), 1);
  assert.deepEqual(await decideGiftItems(waiting.id, Object.fromEntries(waiting.lines.map((line) => [line.id, true])), user.id), { ok: true, approved: 2, rejected: 0 });
  const gift = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: multi.id }, include: { lines: { orderBy: { position: "asc" } } } });
  assert.deepEqual(gift.lines.map((line) => [line.position, line.productId, line.quantity]), [[0, cloth.id, 1], [1, napkins.id, 3]], "the same product twice is one line with the units added up");
  assert.deepEqual([gift.productId, gift.quantity, gift.status, gift.approvedById], [cloth.id, 1, "approved", user.id]);

  // The ERP receives every line.
  const { erpOrderFor } = await import("@/lib/erp");
  const forErp = await db.giftOrder.findUniqueOrThrow({
    where: { id: gift.id },
    select: {
      id: true, status: true, quantity: true, approvedAt: true, approvalNote: true, erpSentAt: true, erpUrl: true, campaignCreatorId: true,
      shipName: true, address1: true, address2: true, city: true, state: true, postalCode: true, country: true, phone: true,
      product: { select: { sku: true, asin: true, title: true, color: true, size: true, price: true } },
      lines: { where: SENT_LINES, orderBy: { position: "asc" }, select: { quantity: true, product: { select: { sku: true, asin: true, title: true, color: true, size: true, price: true } } } },
      campaignCreator: { select: { campaign: { select: { name: true, brandId: true } }, influencer: { select: { name: true, email: true, profiles: { where: { platform: "instagram" }, select: { handle: true }, take: 1 } } } } },
    },
  });
  const order = erpOrderFor(forErp as never);
  assert.deepEqual(order.lines.map((line) => [line.sku, line.quantity]), [["ML-CLOTH", 1], ["ML-NAP", 3]]);

  // The Amazon file has one row per product under the same order ID; the one-click order sends every item.
  const route = readFileSync("src/app/(app)/orders/export/route.ts", "utf8");
  assert.ok(route.includes("order.lines.length > 0 ? order.lines : [{ product: order.product, quantity: order.quantity }]") && route.includes("MerchantFulfillmentOrderItemID: `${reference}-${index + 1}`"));
  assert.ok(readFileSync("src/lib/mcf-flow.ts", "utf8").includes("gift.lines.length > 0 ? gift.lines : [{ product: gift.product, quantity: gift.quantity }]"));
  // Every way out reads only the items a person approved.
  assert.ok(route.includes('lines: { where: SENT_LINES, orderBy: { position: "asc" }, select: { quantity: true, product: { select: { sku: true } } } }'), "the Amazon file");
  assert.ok(readFileSync("src/lib/mcf-flow.ts", "utf8").includes('lines: { where: SENT_LINES, orderBy: { position: "asc" }, select: { quantity: true, product: { select: { sku: true } } } }'), "one-click Amazon orders");
  assert.ok(readFileSync("src/lib/erp.ts", "utf8").includes('lines: { where: SENT_LINES, orderBy: { position: "asc" }'), "the ERP");
});

test("Several-product gifts count in full everywhere, every country leaves as its code, the typed email is checked against do-not-contact, and an unsent gift's address can be edited", async () => {
  const { giftValueUsd, giftItems } = await import("@/lib/gifts");
  const { countryCode } = await import("@/lib/mcf");
  // Value of all products, not just line 1; older single-product gifts unchanged.
  const multi = { quantity: 1, product: { price: 20 }, lines: [{ quantity: 1, product: { price: 20 } }, { quantity: 2, product: { price: 35 } }] };
  assert.equal(giftValueUsd(multi), 90);
  assert.equal(giftValueUsd({ quantity: 3, product: { price: 10 } }), 30);
  assert.equal(giftValueUsd({ quantity: 1, product: { price: null } }), null);
  assert.equal(giftItems(multi).length, 2);
  for (const file of ["src/lib/creator-figures.ts", "src/lib/creator-card-data.ts"]) assert.ok(readFileSync(file, "utf8").includes("giftValueUsd(gift)"), `${file} values the whole gift`);

  // The Country dropdown stores names; the ERP, the Amazon file and one-click orders get the code.
  for (const [name, code] of [["United States", "US"], ["Germany", "DE"], ["Canada", "CA"], ["United Kingdom", "GB"], ["India", "IN"], ["usa", "US"], ["CA", "CA"]] as const) assert.equal(countryCode(name), code, `${name} -> ${code}`);
  assert.equal(countryCode("Atlantis"), null);
  assert.ok(!readFileSync("src/app/(app)/orders/export/route.ts", "utf8").includes("COUNTRY_CODES"), "the Amazon file uses the same country codes as everything else");

  // A typed email (and, for a new creator, the handle) is checked against do-not-contact before anything is written.
  const action = readFileSync("src/actions/gift-entry.ts", "utf8");
  const byHand = action.slice(action.indexOf("export async function enterGiftByHand"), action.indexOf("function itemsFrom"));
  assert.ok(byHand.indexOf("doNotContact(email") > 0 && byHand.indexOf("doNotContact(email") < byHand.indexOf("saveGiftChoice("), "Enter gift by hand checks the typed email first");
  const fromGifts = action.slice(action.indexOf("export async function giftNewCreator"), action.indexOf("export async function enterGiftByHand"));
  assert.ok(fromGifts.indexOf("doNotContact(email, [{ platform, handle }])") > 0 && fromGifts.indexOf("doNotContact(") < fromGifts.indexOf("db.$transaction("), "Gift a creator checks before creating anyone");

  // Edit address: own brand only, never once the gift has left, same address rules, history without the address.
  const edit = action.slice(action.indexOf("export async function editGiftAddress"));
  assert.ok(edit.includes("...allowed(user).gifts"), "only a gift of this person's brand");
  assert.ok(edit.includes("where: { id: gift.id, erpSentAt: null, mcfSentAt: null, status: { in: [...EDITABLE_GIFT_STATUSES] } }"), "written only while unsent, checked in the write itself");
  assert.ok(edit.includes("checkAddress(") && edit.includes("sealAddress("), "same rules, still encrypted");
  assert.ok(edit.includes("erpError: null"), "the ERP's last refusal is cleared so the order can be sent again");
  assert.match(edit, /body: `Shipping address of the gift order edited by \$\{user\.name\}\.`/, "the history names who changed it, never the address");
  const drawer = readFileSync("src/components/gifts-table.tsx", "utf8");
  assert.ok(drawer.includes('(open.status === "needs_approval" || open.status === "approved") && !open.erp.sentAt && !open.amazon.sentAt ? (\n                  <EditAddressButton'), "the button shows only while the gift is unsent");
});

test("The content link: opening it is only noted; files landing in the creator's Dropbox folder move them to Content received, once", async () => {
  const { recordUploadOpened, ensureDropboxRequest, checkDropboxUploads, ensureUploadUrl, submitPostLink } = await import("@/lib/content-upload");
  const { refreshNextAction } = await import("@/lib/automation");
  const { OPENED_NUDGE_DAYS } = await import("@/lib/next-action");
  // A stand-in Dropbox: token, folders, file requests and folder listings, like the real API's shapes.
  const folders = new Map<string, { id: string; name: string; size: number }[]>();
  const requests: { title: string; destination: string }[] = [];
  const closedRequests: string[] = [];
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const send = (status: number, payload: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(payload)); };
      calls.push(req.url ?? "");
      if (req.url === "/oauth2/token") return send(200, { access_token: "dbx-test-access", expires_in: 14400 });
      if (req.headers.authorization !== "Bearer dbx-test-access") return send(401, { error_summary: "invalid_access_token/" });
      const body = JSON.parse(raw || "{}");
      if (req.url === "/2/files/create_folder_v2") {
        if (folders.has(body.path)) return send(409, { error_summary: "path/conflict/folder/" });
        folders.set(body.path, []);
        return send(200, { metadata: { path_display: body.path } });
      }
      if (req.url === "/2/file_requests/create") {
        requests.push({ title: body.title, destination: body.destination });
        return send(200, { id: `req${requests.length}`, url: `https://www.dropbox.com/request/req${requests.length}`, destination: body.destination });
      }
      if (req.url === "/2/file_requests/update") {
        closedRequests.push(body.id);
        return send(200, { id: body.id, open: body.open });
      }
      if (req.url === "/2/files/list_folder") {
        const files = folders.get(body.path);
        if (!files) return send(409, { error_summary: "path/not_found/" });
        return send(200, { has_more: false, cursor: "c", entries: files.map((file) => ({ ".tag": "file", id: `id:${file.id}`, name: file.name, path_display: `${body.path}/${file.name}`, size: file.size, server_modified: "2026-11-23T10:00:00Z" })) });
      }
      send(404, { error_summary: "not_found/" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const keys = ["DROPBOX_APP_KEY", "DROPBOX_APP_SECRET", "DROPBOX_REFRESH_TOKEN", "DROPBOX_API_URL", "DROPBOX_AUTH_URL"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, { DROPBOX_APP_KEY: "k", DROPBOX_APP_SECRET: "s", DROPBOX_REFRESH_TOKEN: "r", DROPBOX_API_URL: `http://127.0.0.1:${port}/2`, DROPBOX_AUTH_URL: `http://127.0.0.1:${port}/oauth2/token` });
  try {
    const { campaign } = await makeUserAndCampaign("dropbox-links", ["home decor"]);
    const creator = await makeCreator(campaign.id, "dropbox_tara", { status: "content_expected", uploadSentAt: new Date() });
    await ensureUploadUrl(creator.id);
    const load = () => db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id }, select: { id: true, status: true, uploadOpenedAt: true, dropboxRequestUrl: true, dropboxFolder: true, nextAction: true, campaign: { select: { name: true, brandId: true } }, influencer: { select: { name: true, profiles: { where: { platform: "instagram" }, select: { handle: true } } } } } });

    // Opening the link: the first visit is kept, the status does not move.
    const opened = new Date(Date.now() - (OPENED_NUDGE_DAYS + 1) * DAY_MS);
    await recordUploadOpened(creator.id, opened);
    await recordUploadOpened(creator.id, new Date());
    let now = await load();
    assert.equal(now.uploadOpenedAt?.getTime(), opened.getTime(), "a later visit never moves the first one");
    assert.equal(now.status, "content_expected", "opening the link is not content");
    await refreshNextAction(creator.id);
    assert.equal((await load()).nextAction, "Opened the upload link, sent nothing: nudge the creator");
    // Writing to them after they opened it clears the nudge until the usual reminders.
    await db.campaignCreator.update({ where: { id: creator.id }, data: { lastContactedAt: new Date() } });
    await refreshNextAction(creator.id);
    assert.notEqual((await load()).nextAction, "Opened the upload link, sent nothing: nudge the creator");

    // The Dropbox request is made once, into the creator's own folder.
    const url = await ensureDropboxRequest(await load());
    assert.equal(url, "https://www.dropbox.com/request/req1");
    assert.equal(await ensureDropboxRequest(await load()), url, "reused, never a second request");
    assert.equal(requests.length, 1);
    now = await load();
    assert.match(now.dropboxFolder ?? "", /^\/Creator Setu\/dropbox-links\/@dropbox_tara [a-z0-9]{6}$/);

    // An empty folder changes nothing.
    assert.deepEqual(await checkDropboxUploads(new Date(), 5_000), { checked: 1, newFiles: 0, errors: 0 });
    assert.equal((await load()).status, "content_expected");

    // Clips land: they are recorded once, without a usage answer, and the creator moves to Content received.
    folders.get(now.dropboxFolder!)!.push({ id: "clip1", name: "raw-take-1.mov", size: 3_000_000_000 }, { id: "story1", name: "story-recording.mp4", size: 40_000_000 });
    await db.campaignCreator.update({ where: { id: creator.id }, data: { dropboxCheckedAt: null } });
    const first = await checkDropboxUploads(new Date(), 5_000);
    assert.equal(first.newFiles, 2);
    const assets = await db.contentAsset.findMany({ where: { campaignCreatorId: creator.id }, orderBy: { fileName: "asc" } });
    assert.deepEqual(assets.map((asset) => [asset.fileName, asset.kind, asset.status, asset.usageRights]), [["raw-take-1.mov", "video", "received", null], ["story-recording.mp4", "video", "received", null]]);
    assert.equal(assets[0].sizeBytes, 2_147_483_647, "a file over 2 GB is recorded at the column's limit; the file itself is untouched");
    assert.ok(assets.every((asset) => asset.storageKey.startsWith("dropbox:")));
    assert.equal((await load()).status, "content_received");
    // Checked again (even right away): nothing is counted twice.
    await db.campaignCreator.update({ where: { id: creator.id }, data: { dropboxCheckedAt: null } });
    assert.equal((await checkDropboxUploads(new Date(), 5_000)).newFiles, 0);
    assert.equal(await db.contentAsset.count({ where: { campaignCreatorId: creator.id } }), 2);
    // Renaming a clip inside the folder keeps its Dropbox id: it is not counted again.
    folders.get(now.dropboxFolder!)![0].name = "raw-take-1 FINAL.mov";
    await db.campaignCreator.update({ where: { id: creator.id }, data: { dropboxCheckedAt: null } });
    assert.equal((await checkDropboxUploads(new Date(), 5_000)).newFiles, 0);
    assert.equal(await db.contentAsset.count({ where: { campaignCreatorId: creator.id } }), 2);

    // The post link on the same page records the post and moves them on to Content posted.
    const token = (await db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id }, select: { uploadToken: true } })).uploadToken!;
    assert.equal((await submitPostLink(token, "not a link")).ok, false);
    assert.equal((await submitPostLink(token, "https://example.com/my-blog")).ok, false, "only a post on the creator's own platforms counts");
    assert.equal(await db.post.count({ where: { campaignCreatorId: creator.id } }), 0);
    // A post already recorded for another collaboration is refused, honestly, and nothing moves.
    const other = await makeCreator(campaign.id, "dropbox_other", { status: "content_expected" });
    await db.post.create({ data: { campaignCreatorId: other.id, socialProfileId: (await db.socialProfile.findFirstOrThrow({ where: { influencerId: other.influencerId } })).id, url: "https://www.instagram.com/reel/sharedcollab/" } });
    assert.match(((await submitPostLink(token, "https://www.instagram.com/reel/sharedcollab/")) as { error: string }).error, /already have this post on record/);
    // The same post copied another way (/p/ instead of /reel/, a share link) is still someone else's.
    assert.match(((await submitPostLink(token, "https://www.instagram.com/p/sharedcollab/?igsh=abc")) as { error: string }).error, /already have this post on record/);
    assert.match(((await submitPostLink(token, "https://www.instagram.com/someone/reel/sharedcollab/")) as { error: string }).error, /already have this post on record/);
    assert.equal((await load()).status, "content_received");
    assert.deepEqual(await submitPostLink(token, "https://www.instagram.com/reel/dropboxtara/?igsh=abc"), { ok: true });
    assert.deepEqual(await submitPostLink(token, "https://instagram.com/reel/dropboxtara"), { ok: true }, "the same post again is fine and adds nothing");
    assert.equal(await db.post.count({ where: { campaignCreatorId: creator.id } }), 1);
    assert.equal((await load()).status, "content_posted");
    // An older post of this same collaboration (beyond the few the page loads) is "fine", never "someone else's".
    const socialProfileId = (await db.socialProfile.findFirstOrThrow({ where: { influencerId: (await db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id } })).influencerId } })).id;
    for (let n = 0; n < 6; n++) await db.post.create({ data: { campaignCreatorId: creator.id, socialProfileId, url: `https://www.instagram.com/p/newer${n}/`, createdAt: new Date(Date.now() + (n + 1) * 1000) } });
    assert.deepEqual(await submitPostLink(token, "https://www.instagram.com/p/dropboxtara/"), { ok: true }, "the first post, copied as /p/, is still theirs");

    // A blocked creator's Dropbox upload link is closed on the next check; the folder and files stay.
    const blocked = await makeCreator(campaign.id, "dropbox_blocked", { status: "content_expected", uploadSentAt: new Date() });
    await ensureUploadUrl(blocked.id);
    const blockedLoad = () => db.campaignCreator.findUniqueOrThrow({ where: { id: blocked.id }, select: { id: true, dropboxRequestId: true, dropboxRequestUrl: true, dropboxFolder: true, campaign: { select: { name: true, brandId: true } }, influencer: { select: { name: true, profiles: { where: { platform: "instagram" }, select: { handle: true } } } } } });
    await ensureDropboxRequest(await blockedLoad());
    const requestId = (await blockedLoad()).dropboxRequestId!;
    await db.campaignCreator.update({ where: { id: blocked.id }, data: { status: "unsubscribed" } });
    await checkDropboxUploads(new Date(), 5_000);
    const afterClose = await blockedLoad();
    assert.ok(closedRequests.includes(requestId), "the upload link is closed at Dropbox");
    assert.deepEqual([afterClose.dropboxRequestId, afterClose.dropboxRequestUrl], [null, null]);
    assert.ok(afterClose.dropboxFolder, "the folder is kept");

    // A background run never waits on Dropbox past its own deadline.
    const { listFiles, DropboxOutOfTime } = await import("@/lib/dropbox");
    await assert.rejects(listFiles(afterClose.dropboxFolder!, 500, Date.now() + 100), DropboxOutOfTime);

    // The team's file links open the files in Dropbox, never a storage address.
    const { presignView } = await import("@/lib/content-storage");
    assert.match(await presignView(assets[0].storageKey, assets[0].contentType), /^https:\/\/www\.dropbox\.com\/home\/Apps\/Creator%20Setu\/Creator%20Setu\/dropbox-links\/.+\?preview=raw-take-1\.mov$/);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    server.close();
  }
});

test("The post finder suggests posts about our gift after it shipped, never records one by itself, and refreshes a confirmed post's numbers", async () => {
  const { whyOurs, findCreatorPosts } = await import("@/lib/post-finder");
  const { sealAddress } = await import("@/lib/address-crypto");
  const { confirmPostCandidate, dismissPostCandidate } = await import("@/lib/post-finder");

  // What counts as ours.
  assert.equal(whyOurs("Love my @cottonprintclub napkins", "cotton-print-club", []), "mentions cottonprintclub");
  assert.match(whyOurs("New linen from Cotton Print Club!", "cotton-print-club", []) ?? "", /^mentions cotton ?print ?club$/);
  assert.equal(whyOurs("My new tablecloth is here", "cotton-print-club", ["Tablecloth"]), "mentions tablecloth (product word)");
  assert.equal(whyOurs("Coffee time", "cotton-print-club", ["Tablecloth"]), null);
  assert.equal(whyOurs("cpc vibes", "cotton-print-club", []), null, "very short brand names are not used");
  // The product as creators write it: singular, plural, other names (24 Nov 2026).
  const { productWords } = await import("@/lib/post-finder");
  assert.equal(whyOurs("Look at this napkin fold", "cotton-print-club", productWords("Napkins")), "mentions napkin (product word)");
  assert.equal(whyOurs("New runners for the dining table", "cotton-print-club", productWords("Table Runner")), "mentions runner (product word)");
  assert.equal(whyOurs("Cushion covers for autumn", "cotton-print-club", productWords("Pillow Cover")), "mentions cushion cover (product word)");
  assert.equal(whyOurs("Two place mats and a candle", "cotton-print-club", productWords("Placemats")), "mentions place mat (product word)");
  assert.equal(whyOurs("My new dresses", "cotton-print-club", productWords("Dress")), "mentions dress (product word)");
  assert.equal(whyOurs("A rugged hike today", "cotton-print-club", productWords("Rug")), null, "a word inside another word does not count");
  assert.equal(whyOurs("Coffee time", "cotton-print-club", productWords("Napkins")), null);
  assert.equal(whyOurs("New place-mats for brunch", "cotton-print-club", productWords("Placemats")), "mentions place mat (product word)", "a hyphen reads as a space");
  assert.equal(whyOurs("Our tree skirt finally arrived!", "cotton-print-club", productWords("Christmas Tree Skirt")), "mentions tree skirt (product word)");
  assert.equal(whyOurs("my new dish", "cotton-print-club", productWords("Dishes")), "mentions dish (product word)");
  assert.deepEqual(productWords("Canvas"), ["canvas"], "canvas is not made singular");
  assert.deepEqual(productWords("Doilies"), ["doilies", "doily"]);

  const { user, campaign } = await makeUserAndCampaign("post-finder", ["home decor"]);
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "cotton-print-club" } });
  const product = await db.product.create({ data: { brandId: "cotton-print-club", sku: "PF-TC-01", title: "Tablecloth", color: "Sage", stock: 5 } });
  const creator = await makeCreator(campaign.id, "finder_mia", { status: "content_expected" });
  await db.giftOrder.create({
    data: { campaignCreatorId: creator.id, productId: product.id, status: "delivered", shippedAt: new Date(Date.now() - 10 * DAY_MS), deliveredAt: new Date(Date.now() - 6 * DAY_MS), ...sealAddress({ shipName: "Mia", address1: "1 Main St", address2: null, city: "Austin", state: "TX", postalCode: "73301", country: "United States", phone: null }) },
  });

  // First read: the brand post and the product post are suggested; the unrelated and the old one are not. Nothing is recorded.
  const run = await findCreatorPosts(new Date(), 10_000);
  assert.equal(run.suggested, 2);
  const suggested = await db.postCandidate.findMany({ where: { campaignCreatorId: creator.id }, orderBy: { postedAt: "desc" } });
  assert.deepEqual(suggested.map((item) => [item.url.split("/").at(-2), item.matchedOn, item.status]), [
    ["finder_miabrand", "mentions cottonprintclub", "suggested"],
    ["finder_miaprod", "mentions tablecloth (product word)", "suggested"],
  ]);
  assert.equal(suggested[0].views, 4100);
  assert.equal(await db.post.count({ where: { campaignCreatorId: creator.id } }), 0, "a suggestion is not a post until a person says so");
  assert.equal((await readCreator(creator.id)).status, "content_expected");
  assert.equal((await readCreator(creator.id)).nextAction, "Check the post Setu found");
  // While a found post waits for a person, the automatic "no content" close leaves the creator alone.
  const { runAutomations } = await import("@/lib/automation");
  await db.campaignCreator.update({ where: { id: creator.id }, data: { contentDueAt: new Date(Date.now() - 400 * DAY_MS) } });
  await runAutomations("manual");
  assert.equal((await readCreator(creator.id)).status, "content_expected", "not closed as no content while a suggestion waits");

  // Read again the same day: nothing new, nobody read twice.
  assert.equal((await findCreatorPosts(new Date(), 10_000)).checked, 0);

  // A person confirms the brand post and dismisses the other.
  assert.deepEqual(await confirmPostCandidate(suggested[0].id, user.id), { ok: true });
  assert.deepEqual(await confirmPostCandidate(suggested[0].id, user.id), { ok: false, error: "This suggestion was already handled." });
  // A post already recorded for another collaboration is never borrowed by confirming.
  const someoneElse = await makeCreator(campaign.id, "finder_other", { status: "content_expected" });
  await db.post.create({ data: { campaignCreatorId: someoneElse.id, socialProfileId: (await db.socialProfile.findFirstOrThrow({ where: { influencerId: someoneElse.influencerId } })).id, url: suggested[1].url } });
  assert.deepEqual(await confirmPostCandidate(suggested[1].id, user.id), { ok: false, error: "This post is already recorded for another collaboration. Dismiss it here." });
  assert.deepEqual(await dismissPostCandidate(suggested[1].id, user.id), { ok: true });
  const post = await db.post.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, include: { metrics: true } });
  assert.equal(post.mentionsBrand, true);
  assert.deepEqual(post.metrics.map((metric) => [metric.likes, metric.views]), [[120, 4100]]);
  assert.equal((await readCreator(creator.id)).status, "content_posted");

  // The next day: the dismissed post is never suggested again, and the confirmed one gets today's numbers.
  finderLikes.set("finder_mia", 175);
  await db.campaignCreator.update({ where: { id: creator.id }, data: { postsCheckedAt: new Date(Date.now() - 2 * DAY_MS) } });
  await db.metric.updateMany({ where: { postId: post.id }, data: { capturedAt: new Date(Date.now() - DAY_MS) } });
  const next = await findCreatorPosts(new Date(), 10_000);
  assert.deepEqual([next.suggested, next.refreshed], [0, 1]);
  const latest = await db.metric.findFirstOrThrow({ where: { postId: post.id }, orderBy: { capturedAt: "desc" } });
  assert.equal(latest.likes, 175);
  assert.equal(await db.postCandidate.count({ where: { campaignCreatorId: creator.id } }), 2);

  // The team's buttons only reach their own brand's suggestions, and checks come before anything changes.
  const action = readFileSync("src/actions/post-finder.ts", "utf8");
  assert.ok(action.includes("campaignCreator: allowed(user).creators") && action.indexOf("inScope(") < action.indexOf("confirmPostCandidate(candidate.id"));
});

test("The upload page notes the visit, offers Dropbox for the clips and a box for the post link, and no longer asks about usage rights", () => {
  const page = readFileSync("src/app/upload/[token]/page.tsx", "utf8");
  // Link previews (chat apps, mail scanners) fetch the page but run no scripts: the server render records nothing
  // and creates nothing; the creator's browser notes the visit, and the Dropbox page is made when they press the button.
  assert.ok(!page.includes("recordUploadOpened(") && !page.includes("ensureDropboxRequest("), "rendering the page records and creates nothing");
  assert.ok(page.includes("<OpenedBeacon token={token} />") && page.includes("<DropboxButton token={token} />"));
  assert.ok(page.includes("1. Your raw content") && page.includes("2. Your posted content") && page.includes("<PostLinkForm"));
  const actions = readFileSync("src/actions/content-upload.ts", "utf8");
  const opener = actions.slice(actions.indexOf("export async function openDropboxUpload"));
  assert.ok(opener.indexOf("hitRateLimit(") < opener.indexOf("loadUploadTarget(") && opener.indexOf("loadUploadTarget(") < opener.indexOf("ensureDropboxRequest("), "rate limited, then only for a valid link");
  assert.ok(opener.includes("ensureDropboxRequest(creator, Date.now() + 7_000).catch(") && /\n {4}return null;\r?\n {2}\}\);/.test(opener) && opener.includes("The upload page is not available right now"), "a Dropbox hiccup gives the creator a message, never an error page");
  const form = readFileSync("src/app/upload/[token]/upload-form.tsx", "utf8");
  assert.ok(!form.includes("How may we use it?") && !form.includes("Please choose how we may use your content."), "the usage question is gone");
  assert.ok(!readFileSync("src/lib/content-upload.ts", "utf8").includes('status: "content_posted" } });\n      await tx.activity.create({\n        data: { userId: actor, automated: true, campaignCreatorId: creator.id, influencerId: creator.influencerId, kind: "status_change", body: `${statusChangeText(creator.status, "content_posted")}: the creator sent their files'), "files arriving never claim a post");
});

test("ERP product list: read with the key, applied on the Amazon report's rules (team's offer choice kept, nothing deleted), ETag answered with 304, a bad answer changes nothing", async () => {
  const { syncErpProducts, lastErpProductsRun, erpProductsDue } = await import("@/lib/erp-products");
  const { categoryFromName } = await import("@/lib/amazon-listing");

  // A short product name from the listing name alone.
  assert.equal(categoryFromName("Ridhi Indigo Hand Block Print Table Runner 14x72"), "Table Runner");
  assert.equal(categoryFromName("Cotton Print Club Marigold Tablecloth 60x90"), "Tablecloth");
  assert.equal(categoryFromName("Set of 4 Cloth Napkins, Sage"), "Napkins");
  assert.equal(categoryFromName("Floral Cushion Cover 18x18"), "Pillow Cover");
  assert.equal(categoryFromName("Something new"), "Other");
  // Real listing names that a word in them could mislead (checked against the stored catalogue).
  assert.equal(categoryFromName("Ridhi Taupe Quilted Water Bottle Holder Bag with Strap and Flap Closure"), "Water Bottle Holder");
  assert.equal(categoryFromName("Ridhi Queen Quilt Set with 2 Pillow Shams"), "Reversible Quilt");
  assert.equal(categoryFromName("Quilted Cotton Tote Bag, a Perfect Stocking Stuffer"), "Tote Bag");
  assert.equal(categoryFromName("CPC Emerald Green Block Print Cotton Pen Holder Set of 2"), "Desk Organizer");
  // Daily automations never mistake an ERP read for their own run.
  assert.ok(readFileSync("src/lib/automation.ts", "utf8").includes("where: { trigger: { notIn: NOT_AUTOMATION_RUNS } }"));
  assert.ok(readFileSync("src/app/(app)/today/page.tsx", "utf8").includes("trigger: { notIn: NOT_AUTOMATION_RUNS }"));

  await db.product.createMany({
    data: [
      { brandId: "cotton-print-club", sku: "ERPT-TC-1", title: "Tablecloth", color: "Marigold", stock: 1, giftable: false },
      { brandId: "cotton-print-club", sku: "ERPT-GONE", title: "Napkins", stock: 3, giftable: true },
      // Stored under CPC, listed by the ERP under Ridhi: left as it is, never hidden as "missing".
      { brandId: "cotton-print-club", sku: "ERPT-MIXED", title: "Coasters", stock: 4, giftable: true },
    ],
  });
  const KEY = "erp-products-test-key";
  let feed: unknown = null;
  const seen: { auth?: string; ifNoneMatch?: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, ifNoneMatch: req.headers["if-none-match"] as string | undefined });
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: `bad key ${req.headers.authorization ?? ""}` }));
      return;
    }
    if (req.headers["if-none-match"] === '"v1"') {
      res.writeHead(304).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", etag: '"v1"' }).end(JSON.stringify(feed));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const saved = { url: process.env.ERP_PRODUCTS_URL, key: process.env.ERP_PRODUCTS_KEY, header: process.env.ERP_PRODUCTS_KEY_HEADER };
  const product = (sku: string) => db.product.findUniqueOrThrow({ where: { sku } });
  try {
    delete process.env.ERP_PRODUCTS_URL;
    delete process.env.ERP_PRODUCTS_KEY;
    delete process.env.ERP_PRODUCTS_KEY_HEADER;
    assert.equal((await syncErpProducts()).outcome, "skipped", "not set up: nothing is read");

    process.env.ERP_PRODUCTS_URL = `http://127.0.0.1:${port}/functions/v1/creator-products`;
    process.env.ERP_PRODUCTS_KEY = "the-wrong-key";
    const row = (sku: string, brand: string, title: string, extra: Record<string, unknown> = {}) => ({
      sku, asin: null, parent_asin: null, brand, title, colour: null, size: null, image_url: null, amazon_url: null, is_live: true, amazon_status: "Active", fba_stock: 0, price_usd: null, ...extra,
    });
    feed = {
      ok: true,
      count: 6,
      refreshed_at: "2026-11-24T05:00:00Z",
      products: [
        row("ERPT-TC-1", "cotton-print-club", "Cotton Print Club Marigold Tablecloth 60x90", { colour: "Marigold", fba_stock: 42, asin: "B0ERPTEST1", image_url: "https://m.media-amazon.com/images/I/test.jpg", image_urls: ["https://m.media-amazon.com/images/I/test.jpg", "https://m.media-amazon.com/images/I/test-2.jpg", "http://insecure.example/x.jpg", "https://m.media-amazon.com/images/I/test-3.jpg"] }),
        row("ERPT-NEW-1", "ridhi", "Ridhi Indigo Hand Block Print Table Runner 14x72", { fba_stock: 5, asin: "B0ERPTEST2" }),
        row("ERPT-NEW-2", "ridhi", "Fabricrush Floral Dress", { fba_stock: 9 }),
        row("ERPT-NEW-3", "cotton-print-club", "PreppyLoom Washable Rug", { fba_stock: 2 }),
        row("ERPT-GONE", "cotton-print-club", "Cotton Print Club Sage Napkins", { is_live: false, amazon_status: "Inactive" }),
        row("ERPT-ACME", "acme", "Someone else's product"),
        row("ERPT-MIXED", "ridhi", "Ridhi Coasters", { fba_stock: "7" }),
        row("ERPT-TEXTNUM", "ridhi", "Ridhi Sage Napkins Set of 4", { fba_stock: "12", price_usd: "24.99", is_live: "true" }),
      ],
    };
    const refused = await syncErpProducts({ force: true });
    assert.equal(refused.outcome, "failed");
    assert.match(refused.message, /refused Creator Setu's key/);
    assert.equal((await product("ERPT-TC-1")).stock, 1, "a refused read changes nothing");
    assert.equal(await db.product.count({ where: { sku: "ERPT-NEW-1" } }), 0);

    process.env.ERP_PRODUCTS_KEY = KEY;
    const first = await syncErpProducts({ force: true });
    assert.equal(first.outcome, "updated", first.message);
    const tc = await product("ERPT-TC-1");
    assert.equal(tc.stock, 42, "stock is the ERP's Amazon warehouse count");
    assert.equal(tc.giftable, false, "the team's choice to not offer it stays");
    assert.equal(tc.title, "Tablecloth");
    assert.equal(tc.listingName, "Cotton Print Club Marigold Tablecloth 60x90");
    assert.equal(tc.amazonUrl, "https://www.amazon.com/dp/B0ERPTEST1");
    assert.equal(tc.imageUrl, "https://m.media-amazon.com/images/I/test.jpg");
    assert.deepEqual(tc.imageUrls, ["https://m.media-amazon.com/images/I/test-2.jpg", "https://m.media-amazon.com/images/I/test-3.jpg"], "the ERP's extra photos, without the main one or a non-https one");
    assert.deepEqual((await product("ERPT-NEW-1")).imageUrls, [], "no extra photos sent: none invented");
    const runner = await product("ERPT-NEW-1");
    assert.deepEqual([runner.brandId, runner.title, runner.giftable, runner.archived, runner.stock], ["ridhi", "Table Runner", true, false, 5], "a new own-label product is added and offered");
    assert.equal((await product("ERPT-NEW-2")).giftable, false, "another label (Fabricrush) is added but not offered");
    assert.equal((await product("ERPT-NEW-3")).giftable, false, "a name without the brand's name is not offered");
    const gone = await product("ERPT-GONE");
    assert.equal(gone.archived, true, "not live on Amazon: hidden");
    assert.equal(await db.product.count({ where: { sku: "ERPT-ACME" } }), 0, "another company's product is left out");
    const mixed = await product("ERPT-MIXED");
    assert.deepEqual([mixed.brandId, mixed.archived, mixed.stock], ["cotton-print-club", false, 4], "a SKU the ERP lists under the other brand is left as it is, not hidden");
    const textNumbers = await product("ERPT-TEXTNUM");
    assert.deepEqual([textNumbers.stock, textNumbers.price?.toFixed(2), textNumbers.archived, textNumbers.title], [12, "24.99", false, "Napkins"], "numbers sent as text are read");

    // Read again too soon: not due. Later: the ETag goes back and a 304 costs nothing.
    assert.equal((await syncErpProducts()).outcome, "skipped");
    const later = await syncErpProducts({ now: new Date(Date.now() + 2 * 60 * 60 * 1000) });
    assert.equal(later.outcome, "unchanged");
    assert.equal(seen.at(-1)?.ifNoneMatch, '"v1"');
    // "Sync now" reads the whole list again (no ETag) and finds nothing to change.
    const again = await syncErpProducts({ force: true });
    assert.equal(again.outcome, "unchanged", again.message);
    assert.equal(seen.at(-1)?.ifNoneMatch, undefined);

    // It comes back live: put back, never re-created.
    (feed as { products: Record<string, unknown>[] }).products[4].is_live = true;
    await syncErpProducts({ force: true });
    assert.equal((await product("ERPT-GONE")).archived, false);
    assert.equal(await db.product.count({ where: { sku: "ERPT-GONE" } }), 1);

    // Odd extra photos from the ERP (only the main one again, a null) never wipe the stored photos or hide the product.
    (feed as { products: Record<string, unknown>[] }).products[0].image_urls = ["https://m.media-amazon.com/images/I/test.jpg", null];
    assert.notEqual((await syncErpProducts({ force: true })).outcome, "failed");
    const kept = await product("ERPT-TC-1");
    assert.equal(kept.archived, false);
    assert.deepEqual(kept.imageUrls, ["https://m.media-amazon.com/images/I/test-2.jpg", "https://m.media-amazon.com/images/I/test-3.jpg"]);

    // A mostly unreadable answer is not applied.
    feed = { ok: true, products: [{ sku: "" }, { nope: 1 }, row("ERPT-TC-1", "cotton-print-club", "x", { fba_stock: 0 })] };
    const bad = await syncErpProducts({ force: true });
    assert.equal(bad.outcome, "failed");
    assert.equal((await product("ERPT-TC-1")).stock, 42, "nothing changed on a bad answer");
    feed = { ok: false, error: "down" };
    assert.equal((await syncErpProducts({ force: true })).outcome, "failed");

    // The key is never stored, even when the other side echoes it back.
    const calls = await db.apiCall.findMany({ where: { service: "erp_products" } });
    assert.ok(calls.length >= 6 && calls.every((call) => !(call.error ?? "").includes(KEY)));
    assert.match((await lastErpProductsRun())?.summary.message ?? "", /not the product list/);

    // A failed read waits an hour like a good one, as its message says, instead of retrying every ten minutes.
    assert.equal(await erpProductsDue(new Date()), false);
    assert.equal(await erpProductsDue(new Date(Date.now() + 3 * 60 * 60 * 1000)), true);
    // A row that does not say whether it is live is unreadable, never quietly hidden.
    feed = { ok: true, products: [{ sku: "ERPT-TC-1", brand: "cotton-print-club", title: "x", fba_stock: 1 }] };
    assert.equal((await syncErpProducts({ force: true })).outcome, "failed");
    assert.equal((await product("ERPT-TC-1")).archived, false);
    // Only Amazon listings (with an ASIN) can go missing from the ERP's list; website-only products are not the ERP's to hide.
    assert.ok(readFileSync("src/lib/products.ts", "utf8").includes("!product.archived && product.asin && !listedAnywhere.has("));
    // When due, the ERP read has the run to itself, never on the Amazon check's tick.
    const tick = readFileSync("src/app/api/cron/jobs/route.ts", "utf8");
    assert.ok(tick.indexOf("now.getUTCMinutes() >= 10 && (await erpProductsDue(now)") < tick.indexOf("await tickJobs(now)"));
  } finally {
    server.close();
    for (const [name, value] of [["ERP_PRODUCTS_URL", saved.url], ["ERP_PRODUCTS_KEY", saved.key], ["ERP_PRODUCTS_KEY_HEADER", saved.header]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("Background connections that stop working are shown to admins (Home and Admin) with what to do; a working run clears it; notes are not written every tick", async () => {
  const { recordHealth, connectionProblems } = await import("@/lib/connection-health");
  const t0 = new Date("2026-11-24T06:00:00Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const notes = () => db.apiCall.count({ where: { service: "post_finder" } });

  await db.apiCall.deleteMany({ where: { service: { in: ["post_finder", "dropbox"] } } });
  await recordHealth("post_finder", true, null, at(0));
  await recordHealth("post_finder", true, null, at(10));
  assert.equal(await notes(), 1, "the same good state is not noted again every tick");
  assert.ok(!(await connectionProblems(at(11))).some((p) => p.service === "post_finder"));

  await recordHealth("post_finder", false, "Meta refused the key (META_ACCESS_TOKEN expired or invalid).", at(20));
  await recordHealth("post_finder", false, "Meta refused the key (META_ACCESS_TOKEN expired or invalid).", at(30));
  assert.equal(await notes(), 2, "a change is noted at once, the same failure again only after an hour");
  const problem = (await connectionProblems(at(31))).find((p) => p.service === "post_finder");
  assert.ok(problem, "the broken connection is shown");
  assert.match(problem!.fix, /META_ACCESS_TOKEN/);
  assert.match(problem!.impact, /stopped finding creators' posts/);

  await recordHealth("post_finder", true, null, at(40));
  assert.ok(!(await connectionProblems(at(41))).some((p) => p.service === "post_finder"), "working again: no longer shown");

  await recordHealth("dropbox", false, "Dropbox refused all 3 folder checks in this run.", at(50));
  assert.ok((await connectionProblems(at(51))).some((p) => p.service === "dropbox"));
  assert.ok(!(await connectionProblems(at(50 + 4 * 24 * 60))).some((p) => p.service === "dropbox"), "an old failure with nothing since is no longer shown");

  // Where it is wired: the background steps note their result, only admins see it, and the Admin page explains it.
  const finder = readFileSync("src/lib/post-finder.ts", "utf8");
  assert.ok(finder.includes('recordHealth("post_finder", false, "Meta refused the key'));
  assert.ok(!/RateLimited[^\n]*recordHealth/.test(finder), "Meta's rate limit is a pause, not a problem");
  const uploads = readFileSync("src/lib/content-upload.ts", "utf8");
  assert.ok(uploads.includes('if (errors > 0 && checked === 0) await recordHealth("dropbox", false'));
  // The creator's upload page has its own note, so a working folder check never hides a broken page (and the other way).
  const pageAction = readFileSync("src/actions/content-upload.ts", "utf8");
  assert.ok(pageAction.includes('await recordHealth("dropbox_pages", false, `A creator could not open the upload page') && pageAction.includes('if (url) await recordHealth("dropbox_pages", true);'));
  // A Meta outage or a missing permission is a problem, not "not a professional account"; a run where Meta answered
  // with no posts at all proves nothing and notes nothing.
  const meta = readFileSync("src/lib/fetching/adapters/meta-free.ts", "utf8");
  assert.ok(meta.includes("businessDiscovery(makeCaller(token, deadline), businessId, handle, true)") && meta.includes("if (strict && error instanceof GraphError && error.serviceProblem) throw new MetaUnavailable(error.message);"));
  assert.ok(finder.includes('else if (readOk > 0) await recordHealth("post_finder", true);'));
  // Running out of this run's time is a pause, never a "Meta stopped working" warning; nobody waits past the deadline.
  assert.ok(finder.includes("if (error instanceof MetaOutOfTime) break;") && finder.includes("recentPublicPosts(profile.handle, started + budgetMs + 1_500)"));
  assert.ok(meta.includes('if (left < 300) throw new MetaOutOfTime(') && meta.includes("signal: AbortSignal.timeout(left)"));
  assert.ok(uploads.includes("if (error instanceof DropboxOutOfTime) break;") && uploads.includes("listFiles(creator.dropboxFolder!, 500, deadline)"));
  // A creator marked "no content" is still watched, so a late post is found.
  assert.match(finder, /const WATCHED: CreatorStatus\[\] = \[[^\]]*"no_content"/);
  assert.ok(finder.indexOf('if (!read.ok && read.reason === "not_configured") break;') < finder.indexOf("data: { postsCheckedAt: now }"), "without Meta keys nobody is marked as read");
  const home = readFileSync("src/app/(app)/today/page.tsx", "utf8");
  assert.ok(home.includes('const problemsRead = user.role === "admin" ? connectionProblems(now) : Promise.resolve([]);') && home.includes("const problems = await problemsRead;"), "only admins see it on Home");
  const admin = readFileSync("src/app/(app)/admin/page.tsx", "utf8");
  assert.ok(admin.includes('id="connections"') && admin.includes("What to do:") && admin.includes("dropboxConfigured()"));
});

test("The creator's product page: every photo of a print opens full screen with zoom, and looking never picks it", () => {
  const page = readFileSync("src/app/select/[token]/page.tsx", "utf8");
  assert.ok(page.includes("imageUrls: true") && page.includes("photos: [...new Set([product.imageUrl, ...(product.imageUrls ?? [])]"), "the main photo first, then the listing's other photos");
  assert.ok(!/stock[,:]/.test(page.slice(page.indexOf("const products: SelectableProduct[]"))), "stock numbers stay on the server");
  const form = readFileSync("src/app/select/[token]/selection-form.tsx", "utf8");
  assert.ok(form.includes("<PhotoViewer photos={viewing.photos}") && form.includes("<SeePhotos"));
  // Tapping the photo itself opens it (the magnifier covers the whole photo), and the viewer can pick the print.
  assert.ok(form.includes('className="inset-x-0 top-0 aspect-square"') && form.includes("onChoose={viewing.onChoose}"));
  const viewerSource = readFileSync("src/components/photo-viewer.tsx", "utf8");
  assert.ok(viewerSource.includes('if (event.key === "Tab")'), "Tab stays inside the photos");
  assert.ok(viewerSource.includes("if (zoomed || !many) return;"), "zoomed in, the arrow keys look around instead of changing photo");
  assert.ok(viewerSource.includes("event.touches.length !== 1"), "a two-finger pinch is never a swipe");
  assert.ok(form.includes("event.preventDefault();\n        event.stopPropagation();"), "the magnifier inside a choice never selects it");
  const viewer = readFileSync("src/components/photo-viewer.tsx", "utf8");
  assert.ok(viewer.includes('role="dialog"') && viewer.includes('aria-modal="true"') && viewer.includes('event.key === "Escape"'), "a proper dialog that Esc closes");
  assert.ok(viewer.includes("sizedImage(photos[index], 2000)"), "the big view asks Amazon for a large photo");
});

test("The creator's product page asks for the type first (Rectangle & Square, Round, Ruffle...), then the print, so a long list is split", async () => {
  const { productStyle, CLASSIC } = await import("@/lib/product-style");
  assert.equal(productStyle("Tablecloth", "CPC Agate Green Block Print Ruffle Rectangle Tablecloth 60x90 Inch"), "Ruffle", "any shape of ruffle: the size step shows the shape");
  assert.equal(productStyle("Tablecloth", "Ridhi Light Steel Blue Hand Block Print Cotton Rectangle Tablecloth 90 x 60 inch"), "Rectangle & Square");
  assert.equal(productStyle("Tablecloth", "CPC Pink Sapphire Block Print Cotton Tablecloth Round 120 Inch Home Decor"), "Round");
  assert.equal(productStyle("Tablecloth", "Ridhi Pomegranate Red Rectangle Tablecloth"), "Rectangle & Square", "a colour name is not a finish");
  assert.equal(productStyle("Pillow Cover", "Ridhi Ruffled Square Pillow Cover 18x18"), "Ruffle", "a square ruffled cover");
  assert.equal(productStyle("Pillow Cover", "CPC Piping Cushion Cover"), "Piping");
  assert.equal(productStyle("Napkins", "CPC Cotton Napkins Set of 4"), "Cotton");
  assert.equal(productStyle("Tablecloth", null), "Rectangle & Square", "never Classic for a tablecloth");
  assert.equal(productStyle("Tablecloth", "Ridhi Ruby Red Stripe Hand Block Print Rectangle Tablecloth"), "Rectangle & Square", "a stripe is a print, chosen with the colour");
  assert.equal(productStyle("Tablecloth", "Ridhi Blush Pink Pomegranate Tablecloth 90 x 60", '90" x 60" (Rectangular)'), "Rectangle & Square");
  assert.equal(productStyle("Tote Bag", "CPC Test Plain Tote Bag"), CLASSIC, "other kinds keep Classic");
  assert.equal(productStyle("Tissue Box Cover", "Ridhi Test Ruffle Tissue Box Cover"), "Ruffle", "other kinds keep their finish words");
  const form = readFileSync("src/app/select/[token]/selection-form.tsx", "utf8");
  assert.ok(form.includes('name="pick-style"') && form.includes("ofStyle.filter((product) => (product.color ?? \"\") === color)"), "prints are those of the chosen type");
  assert.ok(form.includes("const style = styles.length === 1 ? styles[0].key : pickedStyle;"), "one type only: no extra step");
  assert.ok(readFileSync("src/app/select/[token]/page.tsx", "utf8").includes("style: productStyle(product.title, product.listingName, product.size)"));
});

/* --------------------------------------------------------------------------
 * 5 Dec 2026 (Aditi): the creator's link uses the Cotton Print Club website menu's groups, for both brands.
 * Names below are made up, written like real Amazon titles.
 * ------------------------------------------------------------------------ */

test("Website menu groups: tablecloths are Rectangle & Square, Round, Ruffle, Marble, Digital or Mahjong", async () => {
  const { productStyle } = await import("@/lib/product-style");
  const t = (name: string, size?: string) => productStyle("Tablecloth", name, size);
  assert.equal(t("CPC Hand Block Print Cotton Test Mist Marble Print Table Cloth 60x90 Inch"), "Marble", "marble was shown as Classic");
  assert.equal(t("CPC Test Mist Marble Print Round Ruffle Tablecloth 90 Inch"), "Marble", "marble comes before ruffle and shape");
  assert.equal(t("Ridhi Test Fern Digital Print Cotton Rectangle Tablecloth 60x120 Inch"), "Digital");
  assert.equal(t("CPC Printed Rectangle Tablecloth 100% Cotton Test Fern Paisley, 90x60 Inch"), "Digital", "digital prints are named Printed without block");
  assert.equal(t("CPC Printed Square Tablecloth 100% Cotton Test Fern Paisley, 54x54 Inch"), "Digital");
  assert.equal(t("Test Coral Block Printed Cotton 60x90 Inch Tablecloth with 6 Napkins"), "Rectangle & Square", "block printed is not digital");
  assert.equal(t("CPC Round Tablecloth- Cotton Indian Block Print Tablecloth -Handmade Printed Washable Cotton 72 Inch Round"), "Round", "block print anywhere in the name wins over printed");
  assert.equal(t("Test Coral Hand Printed Cotton Rectangle Tablecloth 60x90 Inch"), "Rectangle & Square", "hand printed is not digital");
  assert.equal(t("Cotton Print Club-100% Pure Cotton Tablecloth Table Cover"), "Rectangle & Square", "the brand name is not printed");
  assert.equal(t("Test Woodblock Printed Cotton Tablecloth 60x90 Inch"), "Rectangle & Square", "woodblock is block printed");
  assert.equal(t("Test Hand\u2013Printed Cotton Tablecloth 60x90 Inch"), "Rectangle & Square", "an en dash still means hand printed");
  assert.equal(t("CPC Printed Mahjong Tablecloth 100% Cotton Test Lilac, 36x36 Inch"), "Mahjong", "mahjong covers stay with mahjong");
  assert.equal(t("CPC Test Lilac Block Print Mahjong Tablecloth 36x36 Inch Square"), "Mahjong");
  assert.equal(t("CPC Test Lilac Mah Jong Table Cover Ruffle 36x36"), "Mahjong", "mahjong before ruffle, either spelling");
  assert.equal(t("Ridhi Test Coral Ruffled Round Tablecloth 70 Inch"), "Ruffle", "ruffle before round");
  assert.equal(t("CPC Test Coral Block Print Frill Square Tablecloth 52x52 Inch"), "Ruffle");
  assert.equal(t("CPC Test Coral Block Print Oval Tablecloth 60x84 Inch"), "Round", "oval goes with round");
  assert.equal(t("CPC Test Coral Block Print Tablecloth", "70 Inch (Round)"), "Round", "the size field says round");
  assert.equal(t("Ridhi Test Coral Block Print Square Tablecloth 52x52 Inch"), "Rectangle & Square");
  assert.equal(t("Ridhi Test Coral Block Print Cotton Tablecloth"), "Rectangle & Square", "no shape word");
  assert.equal(t("CPC Test Coral Block Print Tablecloth with Ruffles 60x90 Inch"), "Ruffle", "the plural Ruffles");
  assert.equal(t("CPC Test Coral Block Print Tablecloth Perfect for Year Round Dining 60x90 Inch"), "Rectangle & Square", "Year Round is not a shape");
  assert.equal(t("CPC Test Coral Block Print All-Round Use Tablecloth 60x90 Inch"), "Rectangle & Square", "All-Round is not a shape");
  assert.equal(t("CPC Test Coral Block Print Round Tablecloth", '60" x 90" (Rectangular)'), "Rectangle & Square", "the size field's shape decides before the name");
});

test("Website menu groups: pillow covers are Ruffle, Boho, Piping, Bed Pillow and the sham covers", async () => {
  const { productStyle } = await import("@/lib/product-style");
  const p = (name: string, size?: string) => productStyle("Pillow Cover", name, size);
  assert.equal(p("CPC Test Sage Block Print Ruffle Sham Cover 20x26 Inch Set of 2"), "Ruffle Sham");
  assert.equal(p("Ridhi Test Sage Cotton Block Print Piping Sham Cover 20x36 Inch"), "Piping Sham");
  assert.equal(p("CPC Test Sage Scallop Pillow Sham 20x26 Inch"), "Scallop Sham");
  assert.equal(p("CPC Test Sage Block Print Pillow Shams King Set of 2"), "Sham");
  assert.equal(p("CPC Test Sage Block Print Piping Pillow Cover 18x18 Inch"), "Piping");
  assert.equal(p("Ridhi Test Sage Scalloped Throw Pillow Cover 20x20 Inch"), "Scallop");
  assert.equal(p("CPC Test Sage Block Print Ruffle Pillow Cover 20x20 Inch Pack of 2", '20" x 20" (Pack of 2)'), "Ruffle");
  for (const [inName, size] of [["12x20", '20" x 12"'], ["14x36", '36" x 14"'], ["20x54", '54" x 20"'], ["20x30", '30" x 20"'], ["20x36", '36" x 20"'], ["14x20", '20" x 14"']]) {
    assert.equal(p(`CPC Test Sage Block Print Ruffle Pillow Cover ${inName} Inch Pack of 2`, size), "Bed Pillow", `${inName} is a bed pillow cover`);
  }
  assert.equal(p("Ridhi Test Sage Ruffled Lumbar Pillow Cover 12 x 20 Inch"), "Bed Pillow", "the name's size, when the size field has none");
  assert.equal(p("Ridhi Test Sage Ruffle Pillow Cover 18 x 18 Inch"), "Ruffle");
  assert.equal(p("CPC Test Sage Block Print Throw Pillow Cover 18x18 Inch"), "Boho", "a plain throw pillow cover");
  assert.equal(p("CPC Test Sage Pom Pom Throw Pillow Cover 18x18 Inch"), "Boho");
  assert.equal(p("Ridhi Test Sage Block Print Pillow Cover with Ruffles 14x36 Inch"), "Bed Pillow", "the plural Ruffles");
  assert.equal(p("Ridhi Test Sage Block Print Pillow Cover with Ruffles 18x18 Inch"), "Ruffle");
  assert.equal(p("CPC Test Sage Block Print Ruffles Sham Cover 20x26 Inch"), "Ruffle Sham");
});

test("Website menu groups: placemats by embroidery and shape, napkins Cotton or Embroidered", async () => {
  const { productStyle } = await import("@/lib/product-style");
  assert.equal(productStyle("Placemats", "CPC Test Ivory Embroidered Round Placemats Set of 4 15 Inch"), "Embroidered Round");
  assert.equal(productStyle("Placemats", "CPC Test Ivory Embroidery Oval Place Mats Set of 6"), "Embroidered Round");
  assert.equal(productStyle("Placemats", "CPC Test Ivory Hand Embroidered Placemats 13x19 Inch Set of 4"), "Embroidered Rectangle");
  assert.equal(productStyle("Placemats", "Ridhi Test Ivory Block Print Round Placemats Set of 4"), "Round");
  assert.equal(productStyle("Placemats", "Ridhi Test Ivory Scallop Placemats Set of 4", "15 Inch (Round)"), "Round", "scallop placemats go by shape");
  assert.equal(productStyle("Placemats", "Ridhi Test Ivory Scallop Placemats 13x19 Inch Set of 4"), "Rectangle");
  assert.equal(productStyle("Napkins", "CPC Test Ivory Embroidered Cotton Napkins Set of 4"), "Embroidered");
  assert.equal(productStyle("Napkins", "Ridhi Test Ivory Embroidery Dinner Napkins 20x20"), "Embroidered");
  assert.equal(productStyle("Napkins", "Ridhi Test Ivory Block Print Cloth Napkins Set of 6"), "Cotton");
  assert.equal(productStyle("Placemats", "CPC Test Ivory Block Print Placemats for Year Round Dining 13x19 Inch"), "Rectangle", "Year Round is not a shape");
});

test("Website menu kinds: every Reversible Quilt is one type, not Classic and Reversible", async () => {
  const { productStyle, CLASSIC } = await import("@/lib/product-style");
  assert.equal(productStyle("Reversible Quilt", "CPC Test Indigo Reversible Cotton Queen Quilt 90x90 Inch"), CLASSIC);
  assert.equal(productStyle("Reversible Quilt", "CPC Test Indigo Cotton King Quilt Coverlet"), CLASSIC);
  assert.equal(productStyle("Reversible Quilt", "Ridhi Test Indigo Reversible Scallop Queen Quilt"), "Scallop", "other finishes still count");
  assert.equal(productStyle("Tote Bag", "CPC Test Indigo Reversible Tote Bag"), "Reversible", "other kinds keep Reversible");
});

test("Website menu groups: types follow the website's order, with headings as the menu writes them", async () => {
  const { sortStyles, styleHeading } = await import("@/lib/product-style");
  const keys = (kind: string, list: [string, number][]) => sortStyles(kind, list.map(([key, prints]) => ({ key, prints }))).map((style) => style.key);
  assert.deepEqual(
    keys("Tablecloth", [["Mahjong", 50], ["Ruffle", 9], ["Digital", 1], ["Round", 3], ["Marble", 2], ["Rectangle & Square", 1]]),
    ["Rectangle & Square", "Round", "Ruffle", "Marble", "Digital", "Mahjong"],
    "the menu's order, not the most prints",
  );
  assert.deepEqual(
    keys("Pillow Cover", [["Sham", 9], ["Scallop Sham", 8], ["Scallop", 7], ["Piping Sham", 6], ["Ruffle Sham", 5], ["Bed Pillow", 4], ["Piping", 3], ["Boho", 2], ["Ruffle", 1]]),
    ["Ruffle", "Boho", "Piping", "Bed Pillow", "Ruffle Sham", "Piping Sham", "Scallop", "Scallop Sham", "Sham"],
  );
  assert.deepEqual(keys("Napkins", [["Embroidered", 9], ["Cotton", 1]]), ["Cotton", "Embroidered"]);
  assert.deepEqual(keys("Tote Bag", [["Classic", 1], ["Ruffle", 4]]), ["Ruffle", "Classic"], "other kinds: the most prints first, as before");
  assert.equal(styleHeading("Pillow Cover", "Ruffle"), "Ruffle Pillow Covers");
  assert.equal(styleHeading("Pillow Cover", "Bed Pillow"), "Bed Pillow Covers");
  assert.equal(styleHeading("Pillow Cover", "Ruffle Sham"), "Ruffle Sham Covers");
  assert.equal(styleHeading("Pillow Cover", "Sham"), "Sham Covers");
  assert.equal(styleHeading("Tablecloth", "Rectangle & Square"), "Rectangle & Square Tablecloths");
  assert.equal(styleHeading("Placemats", "Embroidered Round"), "Embroidered Round Placemats");
  assert.equal(styleHeading("Napkins", "Cotton"), "Cotton Napkins");
  assert.equal(styleHeading("Tote Bag", "Ruffle"), "Ruffle Tote Bags", "other kinds in the menu's form too");
  assert.equal(styleHeading("Tissue Box Cover", "Classic"), "Classic Tissue Box Covers");
  assert.equal(styleHeading("Lampshade", "Ruffle"), "Ruffle Lampshades");
  assert.equal(styleHeading("Coasters", "Classic"), "Classic Coasters", "an already plural kind gets no second s");
  assert.equal(styleHeading("Desk Organizer", "Piping"), "Piping Desk Organizers");
  const form = readFileSync("src/app/select/[token]/selection-form.tsx", "utf8");
  // 8 Dec 2026: types are keyed kind|type (a Ridhi menu item can mix kinds), so the order is taken from the type's name.
  assert.ok(form.includes("options.map((option) => ({ key: option.style, prints: option.prints }))") && form.includes("styleHeading(entry.kind, entry.style)") && form.includes("`${typeHeading}: print or colour`"), "the page uses the order and the headings");
  // Every SKU is one size: two SKUs of one print in different sizes are both offered, none folded away.
  assert.ok(form.includes('const sizes = [...new Set(ofColor.map((product) => product.size ?? ""))]') && form.includes("This comes in {matches.length} versions."), "each size is a choice, and two SKUs of one size are both reachable");
});

test("Website menu kinds: Photo Frame, Reversible Quilt, Lampshade, old stored titles shown and grouped under the new names", async () => {
  const { categoryFor, categoryFromName } = await import("@/lib/amazon-listing");
  const { kindLabel, kindLabels, kindWhere, renamedKind } = await import("@/lib/product-kind");
  assert.equal(categoryFor("PICTURE_FRAME", "CPC Test Wood Block Print Photo Frame 4x6"), "Photo Frame");
  assert.equal(categoryFor("BLANKET", "CPC Test Reversible Cotton Queen Quilt"), "Reversible Quilt");
  assert.equal(categoryFor("BEDDING_SET", "Ridhi Test Quilt Set with 2 Shams"), "Reversible Quilt");
  assert.equal(categoryFor("LAMPSHADE", "Ridhi Test Basil Pleated Lamp Shade"), "Lampshade");
  assert.equal(categoryFor("LAMPSHAD_SMALL", "Ridhi Test Basil Block Print Lamp Shade Small"), "Lampshade", "a misspelt Amazon type");
  assert.equal(categoryFor("SOMETHING_NEW", "Ridhi Test Basil Handmade Cotton Lampshade"), "Lampshade", "a lampshade by its name");
  assert.equal(categoryFor("TABLECLOTH", "CPC Test Tablecloth"), "Tablecloth", "other kinds keep their names");
  assert.equal(categoryFor("HOME", "Ridhi Test Basil Block Print Lamp Shade Drum 12 Inch"), "Lampshade", "a lampshade under a shared type");
  assert.equal(categoryFor("HOME", "CPC Test Basil Block Print Christmas Stocking"), "Christmas Stocking");
  assert.equal(categoryFor("HOME", "CPC Test Basil Block Print Door Stop"), "Home");
  assert.equal(categoryFromName("CPC Test Wood Picture Frame 5x7"), "Photo Frame");
  assert.equal(categoryFromName("Ridhi Test Pleated Lampshade E26"), "Lampshade");
  assert.equal(categoryFromName("CPC Test King Quilt Coverlet"), "Reversible Quilt");

  assert.equal(kindLabel("Picture Frame"), "Photo Frame");
  assert.equal(kindLabel("Quilt"), "Reversible Quilt");
  assert.equal(kindLabel("Lamp Shade"), "Lampshade");
  assert.equal(kindLabel("Lampshad Small"), "Lampshade");
  assert.equal(kindLabel("Photo Frame"), "Photo Frame", "a new name stays");
  assert.equal(kindLabel("Tablecloth"), "Tablecloth");
  assert.deepEqual(kindLabels(["Picture Frame", "Photo Frame", "Quilt", "Reversible Quilt", "Lamp Shade", "Lampshad Small", "Tablecloth", ""]), ["Photo Frame", "Reversible Quilt", "Lampshade", "Tablecloth"], "old and new titles are one group");

  // The deploy-day script's mapping.
  assert.equal(renamedKind("Picture Frame"), "Photo Frame");
  assert.equal(renamedKind("Quilt"), "Reversible Quilt");
  assert.equal(renamedKind("Lamp Shade"), "Lampshade");
  assert.equal(renamedKind("Lampshad Small"), "Lampshade");
  for (const keep of ["Photo Frame", "Reversible Quilt", "Lampshade", "Tablecloth", "Pillow Cover"]) assert.equal(renamedKind(keep), null, `${keep} keeps its title`);
  const script = readFileSync("scripts/rename-product-kinds.ts", "utf8");
  assert.ok(script.includes('const apply = process.argv.includes("--apply");') && script.includes("if (!apply) {"), "a dry run unless --apply");
  assert.ok(!script.includes("giftOrder"), "gift history is not touched");

  // A campaign offering the new name still offers products stored under the old one, and the other way round.
  const titlesOf = (where: ReturnType<typeof kindWhere>) => (where.OR as { title: { in: string[] } }[])[0].title.in.slice().sort();
  assert.deepEqual(titlesOf(kindWhere(["Photo Frame"])), ["Photo Frame", "Picture Frame"]);
  assert.deepEqual(titlesOf(kindWhere(["Quilt"])), ["Quilt", "Reversible Quilt"]);
  assert.deepEqual(titlesOf(kindWhere(["Tablecloth"])), ["Tablecloth"]);
  assert.equal((kindWhere(["Lampshade"]).OR as unknown[]).length, 3, "misspelt lampshade titles too");

  // Products screen search: the new names shown also find products still stored under the old titles.
  const { productListWhere, renamedKindsMatching } = await import("@/lib/product-list");
  assert.deepEqual(renamedKindsMatching("photo"), ["Photo Frame"]);
  assert.deepEqual(renamedKindsMatching("LAMPSHADE"), ["Lampshade"]);
  assert.deepEqual(renamedKindsMatching("reversible"), ["Reversible Quilt"]);
  assert.deepEqual(renamedKindsMatching("sage"), []);
  const searched = async (q: string) =>
    (await db.product.findMany({ where: { AND: [{ brandId: "kinds-test" }, productListWhere({ q, brand: "", view: "" })] }, select: { sku: true }, orderBy: { sku: "asc" } })).map((row) => row.sku);
  const { giftableProductsWhere } = await import("@/lib/gifts");
  const amazonUrl = "https://www.amazon.com/dp/B0KINDTEST";
  for (const [sku, title] of [["KT-PF", "Picture Frame"], ["KT-PH", "Photo Frame"], ["KT-LS", "Lampshad Small"], ["KT-QU", "Quilt"], ["KT-TC", "Tablecloth"]]) {
    await db.product.create({ data: { brandId: "kinds-test", sku, title, stock: 2, amazonUrl } });
  }
  const offered = async (giftArticles: string[]) =>
    (await db.product.findMany({ where: giftableProductsWhere({ brandId: "kinds-test", giftArticles }), select: { sku: true }, orderBy: { sku: "asc" } })).map((row) => row.sku);
  assert.deepEqual(await offered(["Photo Frame"]), ["KT-PF", "KT-PH"], "a campaign offering Photo Frame offers the old Picture Frame titles too");
  assert.deepEqual(await offered(["Lampshade"]), ["KT-LS"]);
  assert.deepEqual(await offered(["Quilt"]), ["KT-QU"], "a campaign saved before the rename keeps offering its quilts");
  assert.deepEqual(await offered(["Reversible Quilt", "Tablecloth"]), ["KT-QU", "KT-TC"]);
  assert.equal((await offered([])).length, 5, "no kinds chosen: everything offered");
  assert.deepEqual(await searched("photo frame"), ["KT-PF", "KT-PH"], "searching the new name finds old Picture Frame titles");
  assert.deepEqual(await searched("lampshade"), ["KT-LS"]);
  assert.deepEqual(await searched("reversible quilt"), ["KT-QU"]);
  assert.deepEqual(await searched("tablecloth"), ["KT-TC"]);

  // The words shown elsewhere (team screens, messages, Amazon page) use the new names too.
  const { describeProduct } = await import("@/lib/product-list");
  const { productLabel: amazonProductLabel } = await import("@/lib/amazon-stats");
  assert.equal(describeProduct({ title: "Quilt", color: "Indigo", size: "Queen" }), "Reversible Quilt, Indigo, Queen");
  assert.equal(amazonProductLabel({ title: "Picture Frame", color: "Sage", size: "4x6" }), "Photo Frame · Sage · 4x6");
  const { waitingRows } = await import("@/lib/outreach-stats");
  const arrived = new Date("2026-12-01T00:00:00Z");
  const gift = (title: string) => ({ shippedAt: arrived, deliveredAt: arrived, product: { title }, lines: [] });
  const [waiting] = waitingRows(
    [{ id: "cc-kinds", status: "gifted", ownerId: null, followUpsSent: 0, contentDueAt: null, uploadSentAt: null, uploadOpenedAt: null, influencer: { id: "inf-kinds", name: "Test Creator" }, campaign: { name: "Test" }, giftOrders: [gift("Quilt"), gift("Reversible Quilt")], _count: { contentAssets: 0 } }],
    new Date("2026-12-05T00:00:00Z"),
  );
  assert.deepEqual(waiting.products, ["Reversible Quilt"], "an old and a new title are one product in the waiting list");
  assert.ok(readFileSync("src/actions/messages.ts", "utf8").includes("productPhrase({ ...gift.product, title: kindLabel(gift.product.title) })"), "messages to creators say the new names");
  const stats = readFileSync("src/lib/amazon-stats.ts", "utf8");
  assert.ok(stats.includes("kindLabel(product.title)]") && stats.includes("group(row.product ? kindLabel(row.product.title)"), "Amazon sales group old and new titles as one kind");
  for (const file of ["src/components/gifts-table.tsx", "src/app/(app)/influencers/[id]/page.tsx", "src/app/(app)/search/page.tsx", "src/app/(app)/reports/performance/page.tsx", "src/app/(app)/reports/performance/export/route.ts"]) {
    assert.ok(readFileSync(file, "utf8").includes("kindLabel("), `${file} shows the new kind names`);
  }

  // Shown and grouped by the new names wherever a kind is listed.
  assert.ok(readFileSync("src/app/select/[token]/page.tsx", "utf8").includes("const named = offered.map((product) => ({ ...product, title: kindLabel(product.title) }));"));
  assert.ok(readFileSync("src/actions/gift-entry.ts", "utf8").includes("const named = rows.map((row) => ({ ...row, title: kindLabel(row.title) }));"));
  assert.ok(readFileSync("src/lib/gifts.ts", "utf8").includes("kindWhere(campaign.giftArticles)"));
  assert.ok(readFileSync("src/components/journey-forms.tsx", "utf8").includes("defaultChecked={kindLabels(chosenArticles).includes(article)}"));
});

/* --------------------------------------------------------------------------
 * 28 Nov 2026: no automatic gift rules. A person approves each item; only approved items go out.
 * ------------------------------------------------------------------------ */

test("Gift approval item by item: every item needs a choice, at least one approved, decided once; only approved items reach the ERP and Amazon", async () => {
  const { saveGiftChoice } = await import("@/lib/selection-flow");
  const { decideGiftItems } = await import("@/lib/gift-flow");
  const { sealAddress } = await import("@/lib/address-crypto");
  const { allowed } = await import("@/lib/brand-scope");
  const { sendGiftToErp } = await import("@/lib/erp");
  const { sendGiftToAmazon } = await import("@/lib/mcf-flow");
  const { giftItems, giftValueUsd, giftReference } = await import("@/lib/gifts");
  const { user, campaign } = await makeUserAndCampaign("item-checklist", ["home decor"]);
  // Ridhi: the brand with one-click Amazon keys in this test file.
  await db.campaign.update({ where: { id: campaign.id }, data: { brandId: "ridhi" } });
  const amazonUrl = "https://www.amazon.com/dp/B0CHECKLST";
  const runner = await db.product.create({ data: { brandId: "ridhi", sku: "CHK-1", title: "Runner", stock: 9, amazonUrl, price: 50 } });
  const cloth = await db.product.create({ data: { brandId: "ridhi", sku: "CHK-2", title: "Tablecloth", stock: 9, amazonUrl, price: 20 } });
  const napkins = await db.product.create({ data: { brandId: "ridhi", sku: "CHK-3", title: "Napkins", stock: 9, amazonUrl, price: 10 } });
  const load = (id: string) =>
    db.campaignCreator.findUniqueOrThrow({
      where: { id },
      select: { id: true, influencerId: true, status: true, collaborationType: true, approvedFee: true, selectionSentAt: true, campaign: { select: { id: true, brandId: true, giftArticles: true } } },
    });
  const creator = await makeCreatorWithLink(campaign.id, "checklist_three", "token-checklist-three");
  const saved = await saveGiftChoice(await load(creator.id), [{ productId: runner.id, quantity: 1 }, { productId: cloth.id, quantity: 2 }, { productId: napkins.id, quantity: 1 }], usAddress(), { actor: user.id, by: { name: user.name } });
  assert.equal(saved.ok && saved.approved, false);
  const readGift = () => db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, include: { lines: { orderBy: { position: "asc" } } } });
  const waiting = await readGift();
  assert.equal(waiting.status, "needs_approval");
  assert.deepEqual(waiting.lines.map((line) => [line.productId, line.approved, line.decidedById, line.decidedAt]), [[runner.id, null, null, null], [cloth.id, null, null, null], [napkins.id, null, null, null]]);
  const [first, second, third] = waiting.lines.map((line) => line.id);
  const activityBefore = await db.activity.count({ where: { campaignCreatorId: creator.id } });
  const unchanged = async () => {
    const now = await readGift();
    assert.deepEqual([now.status, now.approvedById, now.approvedAt, now.productId, now.quantity], ["needs_approval", null, null, runner.id, 1]);
    assert.ok(now.lines.every((line) => line.approved === null && line.decidedById === null && line.decidedAt === null), "no item decided");
    assert.equal(await db.activity.count({ where: { campaignCreatorId: creator.id } }), activityBefore, "nothing logged");
  };

  // A missing decision (or one that is not a yes/no) is refused, and nothing changes.
  assert.deepEqual(await decideGiftItems(waiting.id, { [first]: true, [second]: false }, user.id), { ok: false, error: "Choose Approve or Don't approve for every item." });
  assert.deepEqual(await decideGiftItems(waiting.id, { [first]: true, [second]: true, [third]: "yes" as unknown as boolean }, user.id), { ok: false, error: "Choose Approve or Don't approve for every item." });
  await unchanged();
  // Nothing approved is refused too: cancelling is the way to send nothing.
  const none = await decideGiftItems(waiting.id, { [first]: false, [second]: false, [third]: false }, user.id);
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : "", /^No item is approved\./);
  await unchanged();

  // Approve two, not the first: the gift is approved in this person's name, its main product is the first approved item.
  const decidedAt = new Date("2026-11-28T10:00:00Z");
  assert.deepEqual(await decideGiftItems(waiting.id, { [first]: false, [second]: true, [third]: true }, user.id, decidedAt), { ok: true, approved: 2, rejected: 1 });
  const approved = await readGift();
  assert.deepEqual([approved.status, approved.approvedById, approved.approvedAt?.getTime()], ["approved", user.id, decidedAt.getTime()]);
  assert.deepEqual([approved.productId, approved.quantity], [cloth.id, 2], "the gift mirrors the first approved item");
  assert.deepEqual(approved.lines.map((line) => [line.id, line.approved, line.decidedById, line.decidedAt?.getTime()]), [
    [first, false, user.id, decidedAt.getTime()],
    [second, true, user.id, decidedAt.getTime()],
    [third, true, user.id, decidedAt.getTime()],
  ]);
  const logged = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: creator.id, body: { startsWith: "Gift order approved item by item." } } });
  assert.equal(logged.body, "Gift order approved item by item. Approved: Tablecloth (SKU CHK-2) x2, Napkins (SKU CHK-3). Not approved: Runner (SKU CHK-1).");
  assert.equal(logged.userId, user.id);

  // Decided once: a second decision is refused and changes nothing.
  assert.deepEqual(await decideGiftItems(waiting.id, { [first]: true, [second]: true, [third]: true }, user.id), { ok: false, error: "This gift is no longer waiting for approval. Refresh the page." });
  assert.deepEqual((await readGift()).lines.map((line) => line.approved), [false, true, true]);

  // An item that was not approved is not counted as given.
  const priced = await db.giftOrder.findUniqueOrThrow({ where: { id: waiting.id }, include: { product: true, lines: { orderBy: { position: "asc" }, include: { product: true } } } });
  assert.deepEqual(giftItems(priced).map((item) => [item.product.sku, item.quantity]), [["CHK-2", 2], ["CHK-3", 1]]);
  assert.equal(giftValueUsd(priced), 50, "2 x 20 + 10, never the 50 runner that was not approved");
  // Each approved item keeps its Amazon price of the day it was approved: a later price change does not move the gift's value.
  assert.deepEqual(priced.lines.map((line) => (line.unitPriceUsd === null ? null : Number(line.unitPriceUsd))), [null, 20, 10]);
  await db.product.update({ where: { id: cloth.id }, data: { price: 99 } });
  const repriced = await db.giftOrder.findUniqueOrThrow({ where: { id: waiting.id }, include: { product: true, lines: { orderBy: { position: "asc" }, include: { product: true } } } });
  assert.equal(giftValueUsd(repriced), 50, "still 2 x 20 + 10 after the tablecloth went up to 99");
  await db.product.update({ where: { id: cloth.id }, data: { price: 20 } });

  // The ERP receives only the two approved items.
  const received: { lines: { sku: string; quantity: number }[] }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      received.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, reference: body.reference, url: `https://erp.example/#creators?ref=${body.reference}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const savedEnv = { url: process.env.ERP_ORDERS_URL, secret: process.env.ERP_SECRET };
  process.env.ERP_ORDERS_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/creator-orders`;
  process.env.ERP_SECRET = "erp-test-key";
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });
  try {
    assert.ok((await sendGiftToErp(waiting.id, scope, user.id)).ok);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].lines.map((line) => [line.sku, line.quantity]), [["CHK-2", 2], ["CHK-3", 1]]);
  } finally {
    process.env.ERP_ORDERS_URL = savedEnv.url;
    process.env.ERP_SECRET = savedEnv.secret;
    server.close();
  }

  // One-click Amazon (the stand-in MCF) receives only the two approved items, numbered 1 and 2.
  Object.assign(spapi, { createFails: "", getFails: false, notFoundAs400: false, onCreate: null, previewUnfulfillable: false, previewDown: false });
  assert.deepEqual(await sendGiftToAmazon(waiting.id, scope, user.id), { ok: true, reference: giftReference(waiting.id) });
  const reference = giftReference(waiting.id);
  assert.deepEqual(spapi.orders.get(reference)?.body.items, [
    { sellerSku: "CHK-2", sellerFulfillmentOrderItemId: `${reference}-1`, quantity: 2 },
    { sellerSku: "CHK-3", sellerFulfillmentOrderItemId: `${reference}-2`, quantity: 1 },
  ]);

  // A gift from before item rows: its one product is the one item, keyed by the gift id, and it gets its row.
  const legacyCreator = await makeCreator(campaign.id, "checklist_legacy", { status: "address_collected" });
  const legacy = await db.giftOrder.create({ data: { campaignCreatorId: legacyCreator.id, productId: runner.id, quantity: 2, status: "needs_approval", ...sealAddress({ shipName: "Old Gift", address1: "1 Elm St", address2: null, city: "Austin", state: "TX", postalCode: "78701", country: "United States", phone: null }) } });
  assert.deepEqual(await decideGiftItems(legacy.id, { [first]: true }, user.id), { ok: false, error: "Choose Approve or Don't approve for every item." }, "a key that is not this gift's is not a decision");
  assert.equal((await decideGiftItems(legacy.id, { [legacy.id]: false }, user.id)).ok, false);
  assert.equal(await db.giftOrderLine.count({ where: { giftOrderId: legacy.id } }), 0);
  assert.deepEqual(await decideGiftItems(legacy.id, { [legacy.id]: true }, user.id, decidedAt), { ok: true, approved: 1, rejected: 0 });
  const legacyNow = await db.giftOrder.findUniqueOrThrow({ where: { id: legacy.id }, include: { lines: true } });
  assert.deepEqual([legacyNow.status, legacyNow.approvedById, legacyNow.productId, legacyNow.quantity], ["approved", user.id, runner.id, 2]);
  assert.deepEqual(legacyNow.lines.map((line) => [line.productId, line.quantity, line.position, line.approved, line.decidedById, line.decidedAt?.getTime()]), [[runner.id, 2, 0, true, user.id, decidedAt.getTime()]]);

  // The old one-click approve does nothing now; approving goes through the checklist, inside the person's brand.
  const actions = readFileSync("src/actions/gifts.ts", "utf8");
  const decide = actions.slice(actions.indexOf("export async function decideGift"));
  const refuse = decide.indexOf(`if (decision === "approve") return "Open the gift and choose Approve or Don't approve for each item.";`);
  assert.ok(refuse > 0, "decideGift(id, \"approve\") only answers with where to approve");
  assert.ok(refuse < decide.indexOf("cancelAtAmazon(") && refuse < decide.indexOf("db.$transaction("), "and returns before anything is written");
  assert.doesNotMatch(decide, /status: "approved"/, "decideGift never approves");
  const approveAction = actions.slice(actions.indexOf("export async function approveGiftItems"), actions.indexOf("export async function decideGift"));
  assert.ok(approveAction.indexOf("requireUser()") > 0 && approveAction.indexOf("giftInScope(giftId, allowed(user))") > approveAction.indexOf("requireUser()"), "signed in and inside the brand");
  assert.ok(approveAction.indexOf("giftInScope(") < approveAction.indexOf("decideGiftItems("), "checked before deciding");
});

test("The creator's link needs a real email that is not on the do-not-contact list; it is kept on the gift, and on the creator only when they had none", async () => {
  const { recordSelection } = await import("@/lib/selection-flow");
  const { campaign } = await makeUserAndCampaign("selection-email", ["home decor"]);
  const product = await db.product.create({ data: { brandId: "test", sku: "EM-1", title: "Tablecloth", color: "Blue", stock: 5, amazonUrl: "https://www.amazon.com/dp/B0EMAILEML" } });
  const address = usAddress();
  const creator = await makeCreatorWithLink(campaign.id, "email_first", "token-email-first");
  const refusedWith = async (token: string, email: string, error: string) => {
    assert.deepEqual(await recordSelection(token, product.id, address, email), { ok: false, error }, `${JSON.stringify(email)} is refused`);
  };

  await refusedWith("token-email-first", "", "Please give your email address, so we can tell you when your gift arrives.");
  await refusedWith("token-email-first", "   ", "Please give your email address, so we can tell you when your gift arrives.");
  await refusedWith("token-email-first", "not-an-email", "Please check your email address.");
  await refusedWith("token-email-first", "jane@", "Please check your email address.");
  await refusedWith("token-email-first", `${"a".repeat(200)}@example.com`, "Please check your email address.");

  // On the do-not-contact list, by email (any case) or by the creator's profile: refused without saying why.
  await db.suppression.create({ data: { email: "blocked@example.com", reason: "Asked not to be contacted" } });
  await refusedWith("token-email-first", " Blocked@Example.com ", "We can't use this email address. Please give another one, or reply to our message.");
  const blockedProfile = await makeCreatorWithLink(campaign.id, "email_blocked_profile", "token-email-blocked-profile");
  await db.suppression.create({ data: { platform: "instagram", handle: "email_blocked_profile", reason: "Asked not to be contacted" } });
  await refusedWith("token-email-blocked-profile", "fine@example.com", "We can't use this email address. Please give another one, or reply to our message.");

  // Every refusal left no gift, kept the links usable and stored no email.
  for (const refused of [creator, blockedProfile]) {
    assert.equal(await db.giftOrder.count({ where: { campaignCreatorId: refused.id } }), 0);
    const row = await db.campaignCreator.findUniqueOrThrow({ where: { id: refused.id }, include: { influencer: true } });
    assert.ok(row.selectionToken, "the link is not spent by a refusal");
    assert.equal(row.influencer.email, null);
  }

  // A good email: trimmed, lower case, on the gift and on the creator who had none.
  const ok = await recordSelection("token-email-first", product.id, address, "  New.Person@Example.com ");
  assert.equal(ok.ok, true);
  const gift = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: creator.id } });
  assert.deepEqual([gift.contactEmail, gift.status], ["new.person@example.com", "needs_approval"]);
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: creator.influencerId } })).email, "new.person@example.com");

  // A creator the team already has an email for keeps it; the gift holds the one given on the link.
  const known = await makeCreatorWithLink(campaign.id, "email_known", "token-email-known");
  await db.influencer.update({ where: { id: known.influencerId }, data: { email: "team-has@example.com" } });
  assert.equal((await recordSelection("token-email-known", product.id, address, "given@example.com")).ok, true);
  assert.equal((await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: known.id } })).contactEmail, "given@example.com");
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: known.influencerId } })).email, "team-has@example.com", "never overwritten");

  // The creator's form sends the email to the action.
  assert.ok(readFileSync("src/actions/selection.ts", "utf8").includes('field(formData, "email"));'));
});

test("ZIP lookup: five digits (or ZIP+4) ask the service for city and two-letter state; anything else, or an unknown ZIP, gives nothing", async () => {
  const { lookupUsZip } = await import("@/lib/zip-lookup");
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url ?? "");
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.url === "/us/78701") return send(200, { "post code": "78701", country: "United States", places: [{ "place name": "Austin", state: "Texas", "state abbreviation": "TX" }] });
    // Only the state's name: still becomes its code.
    if (req.url === "/us/10001") return send(200, { "post code": "10001", places: [{ "place name": "New York City", state: "New York" }] });
    return send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const saved = process.env.ZIP_LOOKUP_URL;
  process.env.ZIP_LOOKUP_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/us`;
  try {
    assert.deepEqual(await lookupUsZip("78701"), { city: "Austin", state: "TX" });
    assert.deepEqual(await lookupUsZip(" 10001 "), { city: "New York City", state: "NY" });
    assert.deepEqual(await lookupUsZip("78701-1234"), { city: "Austin", state: "TX" }, "ZIP+4 sends only the five digits");
    assert.deepEqual(asked, ["/us/78701", "/us/10001", "/us/78701"]);
    assert.equal(await lookupUsZip("00000"), null, "an unknown ZIP (404) gives nothing");
    assert.equal(asked.length, 4);
    for (const bad of ["", "ABCDE", "1234", "123456", "7870I", "78701-12", "78701 1234", "../78701"]) {
      assert.equal(await lookupUsZip(bad), null, `${JSON.stringify(bad)} is not a ZIP`);
    }
    assert.equal(asked.length, 4, "the service is never asked about something that is not a ZIP");
  } finally {
    if (saved === undefined) delete process.env.ZIP_LOOKUP_URL;
    else process.env.ZIP_LOOKUP_URL = saved;
    server.close();
  }

  // The public action is rate limited before it asks anyone.
  const { RATE_LIMITS } = await import("@/lib/rate-limit");
  assert.ok(RATE_LIMITS.zipLookup.max > 0);
  const action = readFileSync("src/actions/selection.ts", "utf8");
  const lookup = action.slice(action.indexOf("export async function lookupZip"));
  assert.ok(lookup.indexOf("hitRateLimit(RATE_LIMITS.zipLookup") > 0 && lookup.indexOf("hitRateLimit(RATE_LIMITS.zipLookup") < lookup.indexOf("lookupUsZip(zip)"));
});

test("Screens after the rules went: Gifts approves by item checklist, Settings says Gift approval, the tracking form is one column, Rachna greets once per part of the day", async () => {
  // No rules file and no rules code left.
  assert.equal(existsSync("config/gift-rules.json"), false);
  assert.equal(existsSync("src/lib/gift-rules.ts"), false);

  const table = readFileSync("src/components/gifts-table.tsx", "utf8");
  assert.ok(!table.includes('decideGift(order.id, "approve")'), "no one-click approve on a row");
  assert.doesNotMatch(table, /decideGift\([^)]*"approve"\)/, "nor anywhere else on the Gifts page");
  assert.ok(table.includes("approveGiftItems(order.id, decisions)"), "approval goes through the item checklist");
  assert.ok(table.includes("function ItemChecklist("));

  const settings = readFileSync("src/app/(app)/settings/page.tsx", "utf8");
  assert.ok(!settings.includes("Gift order rules"));
  assert.ok(settings.includes('title="Gift approval"'));

  const forms = readFileSync("src/components/journey-forms.tsx", "utf8");
  const tracking = forms.slice(forms.indexOf("export function GiftTrackingForm"), forms.indexOf("export function AddPostForm"));
  assert.ok(tracking.length > 0);
  assert.ok(!tracking.includes("sm:grid-cols-4"), "single column");
  assert.doesNotMatch(tracking, /\bh-8\b/, "no squeezed fields");

  const { greetingPeriod, greetingLine, greetingDue, greetingFor } = await import("@/lib/rachna");
  const day = new Date(2026, 9, 23, 10, 0);
  assert.equal(greetingPeriod(day, 9), "2026-10-23:morning");
  assert.equal(greetingPeriod(day, 14), "2026-10-23:afternoon");
  assert.equal(greetingPeriod(day, 19), "2026-10-23:evening");
  assert.equal(greetingPeriod(day, 2), "2026-10-23:evening", "late at night is still evening");
  // Once per part of the day: the morning greeting does not stop the afternoon one.
  assert.equal(greetingDue(greetingPeriod(day, 9), greetingPeriod(day, 10)), false);
  assert.equal(greetingDue(greetingPeriod(day, 9), greetingPeriod(day, 14)), true);
  assert.equal(greetingLine({ name: "Aditi", rest: "1 reply first." }, 14), "Afternoon, Aditi! 1 reply first.");
  assert.equal(greetingLine({ name: "Aditi", rest: "1 reply first." }, 9), "Morning, Aditi! 1 reply first.");
  const speech = greetingFor("Aditi", { replies: 1, parcels: 0, total: 3 }, 9);
  assert.deepEqual(speech.greet, { name: "Aditi", rest: "1 reply first." });
  assert.equal(speech.text, greetingLine(speech.greet!, 9));
  const rachna = readFileSync("src/components/rachna/rachna.tsx", "utf8");
  assert.ok(rachna.includes("<GreetingText greet={bubble.greet} />"), "the word is rebuilt from the clock while shown");
  assert.ok(rachna.includes("greetingPeriod(now, hour)"), "the greeting is remembered per part of the day");
});

test("Creator Connections uploads: a typed month comes back when its upload is taken out, and a link another upload has stays", async () => {
  const { importConnectionsFile, removeConnectionsImport } = await import("@/lib/creator-connections-import");
  const { CONTENT_HEADER, PERFORMANCE_HEADER } = await import("@/lib/creator-connections-file");
  const { nameKey } = await import("@/lib/creator-connections");
  const user = await db.user.create({ data: { name: "cc files admin", email: "cc-files@example.com", passwordHash: "x", role: "admin" } });
  const brandId = "ridhi" as const;
  const month = new Date(Date.UTC(2026, 9, 1));
  const monthsOf = async () => (await db.creatorConnectionsMonth.findMany({ where: { brandId, month } })).filter((row) => nameKey(row.amazonCreatorName) === "testcccreator");

  // A month typed in by hand, then a file for the same person and month (spelt another way).
  await db.creatorConnectionsMonth.create({ data: { brandId, month, amazonCreatorName: "Test CC Creator", clicks: 9, orders: 2, salesUsd: 40, commissionUsd: 4, source: "typed", enteredById: user.id } });
  const day = (date: string, name: string, spend: string, clicks: string, orders: string, sales: string) => [date, "US", "Active", "USD", "Test CC Campaign", "made-up subtitle", "01-Oct-2026", "31-Dec-2026", "25.0", "500", name, "B000TEST01", spend, clicks, orders, sales];
  const uploaded = await importConnectionsFile({ brandId, grid: [[...PERFORMANCE_HEADER], day("05-Oct-2026", "Test CC Creator", "2.50", "10", "1", "10.00"), day("06-Oct-2026", "test cc creator", "$-1.00", "5", "2", "20.00")], fileName: "test-cc.csv", userId: user.id });
  assert.ok(uploaded.ok && uploaded.shape === "performance", "the performance file is saved");
  const fromFile = await monthsOf();
  assert.equal(fromFile.length, 1, "the file month stands in for the typed month: never counted twice");
  assert.deepEqual([fromFile[0].source, fromFile[0].orders, Number(fromFile[0].salesUsd), Number(fromFile[0].commissionUsd)], ["file", 3, 30, 1.5]);

  const performanceImport = await db.reportImport.findFirstOrThrow({ where: { fileName: "test-cc.csv" } });
  assert.ok(await removeConnectionsImport({ importId: performanceImport.id, brandId, userId: user.id }));
  const typedAgain = await monthsOf();
  assert.equal(typedAgain.length, 1, "taking the upload out puts the typed month back");
  assert.deepEqual([typedAgain[0].source, typedAgain[0].amazonCreatorName, typedAgain[0].clicks, typedAgain[0].orders, Number(typedAgain[0].salesUsd), Number(typedAgain[0].commissionUsd)], ["typed", "Test CC Creator", 9, 2, 40, 4], "with the figures as they were typed");
  assert.equal(await db.creatorConnectionsDay.count({ where: { importId: performanceImport.id } }), 0);

  // Two content uploads that share a link: taking the older one out keeps the shared link for the newer one.
  const content = (urls: string[]) => [[...CONTENT_HEADER], ...urls.map((url) => ["Test CC Campaign", "Test CC Creator", url])];
  const first = await importConnectionsFile({ brandId, grid: content(["https://www.amazon.com/shop/testcc-a", "https://pin.it/testcc-b"]), fileName: "test-cc-content-1.csv", userId: user.id });
  const second = await importConnectionsFile({ brandId, grid: content(["https://www.amazon.com/shop/testcc-a"]), fileName: "test-cc-content-2.csv", userId: user.id });
  assert.ok(first.ok && first.shape === "content" && first.added === 2);
  assert.ok(second.ok && second.shape === "content" && second.added === 0 && second.alreadyHad === 1);
  const [firstImport, secondImport] = await Promise.all(["test-cc-content-1.csv", "test-cc-content-2.csv"].map((fileName) => db.reportImport.findFirstOrThrow({ where: { fileName } })));
  assert.ok(await removeConnectionsImport({ importId: firstImport.id, brandId, userId: user.id }));
  const left = await db.creatorConnectionsContent.findMany({ where: { brandId, creatorKey: "testcccreator" } });
  assert.deepEqual(left.map((row) => [row.url, row.importId]), [["https://www.amazon.com/shop/testcc-a", secondImport.id]], "the link the newer upload has stays, now as the newer upload's");
  assert.ok(await removeConnectionsImport({ importId: secondImport.id, brandId, userId: user.id }));
  assert.equal(await db.creatorConnectionsContent.count({ where: { brandId, creatorKey: "testcccreator" } }), 0, "with no upload left, the link goes");
  assert.equal(await db.creatorConnectionsContentImport.count({ where: { importId: { in: [firstImport.id, secondImport.id] } } }), 0);
  await db.creatorConnectionsMonth.deleteMany({ where: { id: typedAgain[0].id } });
});

test("campaign messages: a campaign may reuse a general name, general names stay unique, the selection link offers only featured products, and the actions stay inside the brand", async () => {
  const { recordSelection } = await import("@/lib/selection-flow");
  const { campaign } = await makeUserAndCampaign("campaign-messages", ["christmas"]);
  const other = await db.campaign.create({ data: { name: "campaign-messages-other", brandId: "test", brief: "Other.", nicheKeywords: [], negativeKeywords: [] } });

  // General names stay unique (a partial index; a violation is not provoked here because the in-memory test server
  // drops the connection on one); campaigns reuse a general name, each name once per campaign.
  const indexes = await db.$queryRaw<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Template'`;
  assert.match(indexes.find((row) => row.indexname === "Template_general_name_key")?.indexdef ?? "", /UNIQUE INDEX .*\(name\) WHERE \("campaignId" IS NULL\)/);
  assert.match(indexes.find((row) => row.indexname === "Template_campaignId_name_key")?.indexdef ?? "", /UNIQUE INDEX .*\("campaignId", name\)/);
  assert.ok(!indexes.some((row) => row.indexname === "Template_name_key"), "the global unique name is gone");
  const general = await db.template.create({ data: { name: "CM First touch", purpose: "first", body: "Hi {name}, general." } });
  const version = await db.template.create({ data: { name: "CM First touch", purpose: "first", body: "Hi {name}, Christmas.\n{campaign_products}", campaignId: campaign.id, replacesId: general.id } });
  await db.template.create({ data: { name: "CM First touch", purpose: "first", body: "Hi {name}, other campaign.", campaignId: other.id, replacesId: general.id } });
  assert.equal((await db.template.findMany({ where: { campaignId: campaign.id, archived: false } })).map((t) => t.id).join(), version.id, "only this campaign's own");

  // The selection link: only featured products are offered and accepted.
  const amazonUrl = "https://www.amazon.com/dp/B0CMTEST01";
  const featured = await db.product.create({ data: { brandId: "test", sku: "CM-FEAT", asin: "B0CMTEST01", title: "Tree Skirt", color: "Red", stock: 4, amazonUrl } });
  const plain = await db.product.create({ data: { brandId: "test", sku: "CM-PLAIN", asin: "B0CMTEST02", title: "Napkins", color: "Sage", stock: 4, amazonUrl } });
  await db.campaign.update({ where: { id: campaign.id }, data: { featuredProductIds: [featured.id] } });
  await makeCreatorWithLink(campaign.id, "cm_link", "cm-token-aaaaaaaaaaaaaaaaaaaaaa");
  const refused = await recordSelection("cm-token-aaaaaaaaaaaaaaaaaaaaaa", plain.id, usAddress(), "cm@example.com");
  assert.equal(refused.ok, false, "a product the campaign does not feature is refused");
  const chosen = await recordSelection("cm-token-aaaaaaaaaaaaaaaaaaaaaa", featured.id, usAddress(), "cm@example.com");
  assert.equal(chosen.ok, true);

  // Every campaign-messages action finds the campaign through the person's brand scope; the Message window reads
  // templates of the creator's own campaign only, and a logged template must be general or that campaign's.
  const actions = readFileSync("src/actions/campaign-messages.ts", "utf8");
  assert.ok(actions.includes("allowed(user).campaigns"), "brand scope");
  for (const name of ["addFeaturedProducts", "removeFeaturedProduct", "moveFeaturedProduct", "writeCampaignVersion", "setCampaignTemplateArchived", "saveCampaignTemplate"]) {
    const fn = actions.slice(actions.indexOf(`export async function ${name}`));
    assert.ok(fn.indexOf("campaignInScope(") > 0 && fn.indexOf("campaignInScope(") < fn.indexOf("db."), `${name} checks the campaign first`);
  }
  const messages = readFileSync("src/actions/messages.ts", "utf8");
  assert.ok(messages.includes("where: { campaignId: campaign.id, archived: false }"), "campaign templates of the creator's campaign only");
  assert.ok(messages.includes("OR: [{ campaignId: null }, { campaignId: creator.campaignId }]"), "a logged template is general or the creator's campaign's");
  const admin = readFileSync("src/actions/admin.ts", "utf8");
  assert.ok(admin.includes("where: { id, campaignId: null }"), "the admin page never edits a campaign copy");
});

/* --------------------------------------------------------------------------
 * My Whimsical Corner (MWC), a brand of its own from 5 Dec 2026. Its Amazon listings sit on Cotton Print
 * Club's seller account, so CPC's reports and the ERP's CPC rows carry them. All names below are made up.
 * ------------------------------------------------------------------------ */

test("MWC: CPC's listing report puts Whimsical Corner listings under MWC, moves stored ones from CPC, never touches Ridhi, and an MWC upload keeps to MWC", async () => {
  const { readListingRows } = await import("@/lib/amazon-listing");
  const { importAmazonListings } = await import("@/lib/products");
  const user = await db.user.create({ data: { name: "mwc catalogue", email: "mwc-catalogue@example.com", passwordHash: "x", role: "admin" } });
  const source = { userId: user.id, fileName: "mwc-test-report.xlsx" };
  const MWC = "my-whimsical-corner";
  const CPC = "cotton-print-club";
  const listing = (over: Record<string, string>) => ({
    status: "Active", type: "PILLOW", parentage: "Child", brand: "CPC COTTON PRINT CLUB", idType: "ASIN",
    condition: "New", channel: "Fulfillment by Amazon (NA)", price: "19.99", b2bPrice: "1.00", ...over,
  });
  const read = (rows: Record<string, string>[]) => {
    const parsed = readListingRows(listingSheet(rows));
    assert.ok("listings" in parsed);
    return parsed.listings;
  };
  await db.product.createMany({
    data: [
      // Stored under CPC as "another label" (switched off): its name says Whimsical Corner, so it moves to MWC.
      { brandId: CPC, sku: "MWCT-MOVE", title: "Pillow Insert", listingName: "The Whimsical Corner Test Pillow Insert", asin: "B0MWCTST01", giftable: false },
      { brandId: CPC, sku: "MWCT-CPC", title: "Tablecloth", asin: "B0MWCTST02", giftable: true },
      // Already MWC's and not in CPC's report: a CPC upload must not hide it.
      { brandId: MWC, sku: "MWCT-KEEP", title: "Pillow Insert", asin: "B0MWCTST03", giftable: true },
      // Ridhi's product, whatever its name says, never moves.
      { brandId: "ridhi", sku: "MWCT-RIDHI", title: "Table Runner", giftable: true },
    ],
  });
  const product = (sku: string) => db.product.findUniqueOrThrow({ where: { sku } });

  const cpcReport = read([
    listing({ sku: "MWCT-MOVE", title: "The Whimsical Corner Test Pillow Insert 18x18", id: "B0MWCTST01", size: "18x18" }),
    listing({ sku: "MWCT-NEW", title: "My Whimsical Corner Test Pillow Insert 20x20", brand: "THE WHIMSICAL CORNER", id: "B0MWCTST04", size: "20x20" }),
    listing({ sku: "MWCT-CPC", type: "TABLECLOTH", title: "CPC Test Tablecloth 60x90", id: "B0MWCTST02" }),
    listing({ sku: "MWCT-CPC2", type: "TABLECLOTH", title: "CPC Test Napkins Set of 4", id: "B0MWCTST05" }),
    listing({ sku: "MWCT-RIDHI", title: "The Whimsical Corner Test Runner", id: "B0MWCTST06" }),
  ]);
  // CPC's report is still refused for Ridhi (another seller account).
  assert.match((await importAmazonListings(cpcReport, "ridhi", source))?.error ?? "", /looks like the Cotton Print Club report/);

  const forCpc = await importAmazonListings(cpcReport, CPC, source);
  assert.equal(forCpc?.error, undefined);
  const moved = await product("MWCT-MOVE");
  assert.deepEqual([moved.brandId, moved.giftable, moved.archived], [MWC, true, false], "moved to MWC and offered as MWC's own");
  const added = await product("MWCT-NEW");
  assert.deepEqual([added.brandId, added.giftable], [MWC, true], "a new Whimsical Corner listing is MWC's own product");
  assert.equal((await product("MWCT-CPC")).brandId, CPC, "a CPC listing without the words stays CPC");
  assert.equal((await product("MWCT-CPC2")).brandId, CPC);
  assert.deepEqual([(await product("MWCT-RIDHI")).brandId, (await product("MWCT-RIDHI")).title], ["ridhi", "Table Runner"], "Ridhi's product is left alone");
  assert.equal((await product("MWCT-KEEP")).archived, false, "CPC's report never hides MWC's products: they are another brand now");
  assert.ok(forCpc?.notes?.some((note) => /moved from Cotton Print Club to My Whimsical Corner/.test(note)), "the move is said in plain words");
  assert.ok(forCpc?.notes?.some((note) => /carry the My Whimsical Corner name, so they are kept under MWC/.test(note)));

  // The same account's report uploaded for MWC: only MWC's listings are used, and nothing of CPC is added or hidden.
  const mwcReport = read([
    listing({ sku: "MWCT-MOVE", title: "The Whimsical Corner Test Pillow Insert 18x18", id: "B0MWCTST01", size: "18x18" }),
    listing({ sku: "MWCT-NEW", title: "My Whimsical Corner Test Pillow Insert 20x20", id: "B0MWCTST04", size: "20x20" }),
    listing({ sku: "MWCT-KEEP", title: "The Whimsical Corner Test Pillow Insert 26x26", id: "B0MWCTST03", size: "26x26" }),
    listing({ sku: "MWCT-CPC", type: "TABLECLOTH", title: "CPC Test Tablecloth 60x90", id: "B0MWCTST02" }),
    listing({ sku: "MWCT-CPC3", type: "PLACEMAT", title: "CPC Test Placemats", id: "B0MWCTST07" }),
  ]);
  const forMwc = await importAmazonListings(mwcReport, MWC, source);
  assert.equal(forMwc?.error, undefined);
  assert.equal(await db.product.count({ where: { sku: "MWCT-CPC3" } }), 0, "CPC's listing is not imported by an MWC upload");
  assert.deepEqual([(await product("MWCT-CPC")).brandId, (await product("MWCT-CPC")).archived], [CPC, false], "nor is CPC's product changed or hidden");
  assert.equal((await product("MWCT-KEEP")).size, "26x26", "MWC's own listings are updated");
  assert.equal(await db.product.count({ where: { archived: true, sku: { in: ["MWCT-CPC", "MWCT-CPC2"] } } }), 0, "no CPC product hidden");
  assert.match((await importAmazonListings(read([listing({ sku: "MWCT-X", title: "CPC Test Only", id: "B0MWCTST08" })]), MWC, source))?.error ?? "", /None of the live listings in this report carry the My Whimsical Corner name/);
  assert.match(
    (await importAmazonListings(read([listing({ sku: "MWCT-R1", title: "Ridhi Test Runner", brand: "RIDHI", id: "B0MWCTST09" }), listing({ sku: "MWCT-R2", title: "Ridhi Test Quilt", brand: "RIDHI", id: "B0MWCTST10" })]), MWC, source))?.error ?? "",
    /looks like the Ridhi Block Print report/,
    "Ridhi's report is refused for MWC",
  );
});

test("MWC: the ERP's CPC rows that say Whimsical Corner go to MWC; a CPC row without the words, an ERP brand alone, and Ridhi never move", async () => {
  const { importErpProducts } = await import("@/lib/products");
  const user = await db.user.create({ data: { name: "mwc erp", email: "mwc-erp@example.com", passwordHash: "x", role: "admin" } });
  await db.product.createMany({
    data: [
      { brandId: "cotton-print-club", sku: "MWCE-MOVE", title: "Pillow Insert", giftable: false },
      { brandId: "ridhi", sku: "MWCE-RIDHI", title: "Table Runner", giftable: true },
      { brandId: "cotton-print-club", sku: "MWCE-STAY", title: "Placemats", giftable: true },
    ],
  });
  const row = (sku: string, brand: string, title: string) => ({ sku, asin: null, brand, title, colour: null, size: null, image_url: null, amazon_url: null, is_live: true, fba_stock: 3, price_usd: null });
  const report = await importErpProducts(
    [
      row("MWCE-NEW", "cotton-print-club", "The Whimsical Corner Test Pillow Insert 16x16"),
      row("MWCE-MOVE", "cotton-print-club", "My Whimsical Corner Test Pillow Insert 22x22"),
      row("MWCE-CPC", "cotton-print-club", "CPC Test Coasters"),
      row("MWCE-RIDHI", "ridhi", "Ridhi Whimsical Corner Test Runner"),
      row("MWCE-STAY", "my-whimsical-corner", "CPC Test Placemats"),
    ],
    { userId: user.id, fileName: "the ERP (test)" },
  );
  assert.equal(report?.error, undefined, report?.error);
  const product = (sku: string) => db.product.findUniqueOrThrow({ where: { sku } });
  assert.deepEqual([(await product("MWCE-NEW")).brandId, (await product("MWCE-NEW")).giftable], ["my-whimsical-corner", true]);
  assert.deepEqual([(await product("MWCE-MOVE")).brandId, (await product("MWCE-MOVE")).giftable, (await product("MWCE-MOVE")).stock], ["my-whimsical-corner", true, 3], "moved from CPC to MWC, offered");
  assert.equal((await product("MWCE-CPC")).brandId, "cotton-print-club");
  assert.equal((await product("MWCE-RIDHI")).brandId, "ridhi", "Ridhi is never moved");
  assert.equal((await product("MWCE-STAY")).brandId, "cotton-print-club", "the ERP's brand alone never moves a product whose name does not say so");
  assert.ok(report?.notes?.some((note) => /1 product moved from Cotton Print Club to My Whimsical Corner/.test(note)));
});

test("MWC: someone who works on MWC finds only MWC's campaigns, creators, products and gifts", async () => {
  const { allowed, brandsIn, viewed } = await import("@/lib/brand-scope");
  const user = await db.user.create({ data: { name: "mwc lead", email: "mwc-lead@example.com", passwordHash: "x" } });
  const onMwc = { id: user.id, brandId: "my-whimsical-corner", viewBrand: "my-whimsical-corner" };
  const made = new Map<string, { campaignId: string; creatorId: string; influencerId: string; productId: string; giftId: string }>();
  for (const brandId of ["ridhi", "cotton-print-club", "my-whimsical-corner"]) {
    const campaign = await db.campaign.create({ data: { name: `mwc scope ${brandId}`, brandId, brief: "Gift.", nicheKeywords: [], negativeKeywords: [] } });
    const creator = await makeCreator(campaign.id, `mwc_scope_${brandId.replace(/-/g, "_")}`);
    const productRow = await db.product.create({ data: { brandId, sku: `MWCS-${brandId}`, title: "Pillow Insert" } });
    const gift = await db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: productRow.id, status: "approved", shipName: "Test Person", address1: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "United States" } });
    made.set(brandId, { campaignId: campaign.id, creatorId: creator.id, influencerId: creator.influencerId, productId: productRow.id, giftId: gift.id });
  }
  const mine = made.get("my-whimsical-corner")!;
  const ours = { id: { in: [...made.values()].map((entry) => entry.campaignId) } };
  for (const scope of [viewed(onMwc), allowed(onMwc)]) {
    assert.deepEqual((await db.campaign.findMany({ where: { ...scope.campaigns, ...ours }, select: { id: true } })).map((row) => row.id), [mine.campaignId]);
    assert.deepEqual((await db.campaignCreator.findMany({ where: { ...scope.creators, campaignId: ours.id }, select: { id: true } })).map((row) => row.id), [mine.creatorId]);
    assert.deepEqual((await db.product.findMany({ where: { ...scope.products, sku: { startsWith: "MWCS-" } }, select: { id: true } })).map((row) => row.id), [mine.productId]);
    assert.deepEqual((await db.giftOrder.findMany({ where: { ...scope.gifts, id: { in: [...made.values()].map((entry) => entry.giftId) } }, select: { id: true } })).map((row) => row.id), [mine.giftId]);
    for (const brandId of ["ridhi", "cotton-print-club"]) {
      const theirs = made.get(brandId)!;
      assert.equal(await db.campaign.findFirst({ where: { id: theirs.campaignId, ...scope.campaigns } }), null, `${brandId}'s campaign is not there`);
      assert.equal(await db.influencer.findFirst({ where: { id: theirs.influencerId, ...scope.influencers } }), null, `${brandId}'s creator is not there`);
      assert.equal(await db.product.findFirst({ where: { id: theirs.productId, ...scope.products } }), null, `${brandId}'s product is not there`);
      assert.equal(await db.giftOrder.findFirst({ where: { id: theirs.giftId, ...scope.gifts } }), null, `${brandId}'s gift is not there`);
    }
  }
  assert.deepEqual(brandsIn(allowed(onMwc)).map((brand) => brand.short), ["MWC"]);
  // The sidebar choice cannot widen an MWC account to CPC (they share a seller account, not a team).
  assert.deepEqual(brandsIn(viewed({ ...onMwc, viewBrand: "cotton-print-club" })).map((brand) => brand.short), ["MWC"]);
  // Someone with every brand has three to choose from.
  assert.deepEqual(brandsIn(allowed({ id: user.id, brandId: null, viewBrand: null })).map((brand) => brand.short), ["Ridhi", "CPC", "MWC"]);
});

test("MWC: a Creator Connections download from CPC's seller account is split by campaign, so each brand keeps its own rows", async () => {
  const { importConnectionsFile, removeConnectionsImport } = await import("@/lib/creator-connections-import");
  const { PERFORMANCE_HEADER } = await import("@/lib/creator-connections-file");
  const user = await db.user.create({ data: { name: "mwc cc admin", email: "mwc-cc@example.com", passwordHash: "x", role: "admin" } });
  await db.product.createMany({
    data: [
      { brandId: "my-whimsical-corner", sku: "MWCC-1", asin: "B0MWCCTS01", title: "Pillow Insert" },
      { brandId: "my-whimsical-corner", sku: "MWCC-2", asin: "B0MWCCTS02", title: "Pillow Insert" },
      { brandId: "my-whimsical-corner", sku: "MWCC-3", asin: "B0MWCCTS03", title: "Pillow Insert" },
      { brandId: "cotton-print-club", sku: "MWCC-4", asin: "B0MWCCTS04", title: "Tablecloth" },
    ],
  });
  const day = (date: string, campaign: string, name: string, asin: string, sales: string) => [date, "US", "Active", "USD", campaign, "made-up subtitle", "01-Oct-2026", "31-Dec-2026", "25.0", "500", name, asin, "1.00", "10", "1", sales];
  const mwcCampaign = "My Whimsical Corner Block Print- 25% commission - Test inserts";
  const grid = [
    [...PERFORMANCE_HEADER],
    day("05-Oct-2026", mwcCampaign, "Test MWC Creator", "B0MWCCTS01", "10.00"),
    day("05-Oct-2026", mwcCampaign, "Test MWC Creator", "B0MWCCTS02", "20.00"),
    day("06-Oct-2026", mwcCampaign, "Test MWC Creator", "B0MWCCTS03", "30.00"),
    day("06-Oct-2026", "CPC Test Tablecloths", "Test CPC Creator", "B0MWCCTS04", "40.00"),
  ];
  const forMwc = await importConnectionsFile({ brandId: "my-whimsical-corner", grid, fileName: "mwc-cc-test.csv", userId: user.id });
  assert.ok(forMwc.ok && forMwc.shape === "performance", forMwc.ok ? "" : forMwc.error);
  assert.deepEqual([forMwc.rows, forMwc.salesUsd, forMwc.otherBrandRows, forMwc.otherBrandName], [3, 60, 1, "Cotton Print Club"], "MWC's campaign is saved under MWC; CPC's row is left for CPC's upload");
  const forCpc = await importConnectionsFile({ brandId: "cotton-print-club", grid, fileName: "mwc-cc-test-cpc.csv", userId: user.id });
  assert.ok(forCpc.ok && forCpc.shape === "performance");
  assert.deepEqual([forCpc.rows, forCpc.salesUsd, forCpc.otherBrandRows, forCpc.otherBrandName], [1, 40, 3, "My Whimsical Corner"]);
  const saved = await db.creatorConnectionsDay.groupBy({ by: ["brandId", "campaignName"], where: { campaignName: { in: [mwcCampaign, "CPC Test Tablecloths"] } } });
  assert.deepEqual(saved.map((row) => `${row.brandId}|${row.campaignName}`).sort(), [`cotton-print-club|CPC Test Tablecloths`, `my-whimsical-corner|${mwcCampaign}`]);
  const onlyMwc = await importConnectionsFile({ brandId: "cotton-print-club", grid: grid.slice(0, 4), fileName: "mwc-cc-test-wrong.csv", userId: user.id });
  assert.deepEqual(onlyMwc, { ok: false, error: "Every campaign in this file is My Whimsical Corner's, not Cotton Print Club's. Choose My Whimsical Corner and upload it again." });
  assert.equal((await importConnectionsFile({ brandId: "ridhi", grid, fileName: "mwc-cc-test-ridhi.csv", userId: user.id })).ok, false, "Ridhi still refuses a file of another seller account's products");
  for (const [fileName, brandId] of [["mwc-cc-test.csv", "my-whimsical-corner"], ["mwc-cc-test-cpc.csv", "cotton-print-club"]] as const) {
    const found = await db.reportImport.findFirstOrThrow({ where: { fileName } });
    assert.ok(await removeConnectionsImport({ importId: found.id, brandId, userId: user.id }));
  }
});

test("MWC: CPC's Business Report uploaded under both brands counts every row once: MWC keeps only its own products, the rest stays with CPC", async () => {
  const { importBusinessReport, monthFromField } = await import("@/lib/amazon-import");
  const user = await db.user.create({ data: { name: "mwc business", email: "mwc-business@example.com", passwordHash: "x", role: "admin" } });
  await db.product.createMany({
    data: [
      { brandId: "cotton-print-club", sku: "MWCB-CPC", asin: "B0MWCBTS01", title: "Tablecloth" },
      { brandId: "my-whimsical-corner", sku: "MWCB-MWC", asin: "B0MWCBTS02", title: "Pillow Insert" },
      { brandId: "my-whimsical-corner", sku: "MWCB-MWC2", title: "Pillow Insert" }, // no ASIN yet: found by its SKU
    ],
  });
  const september = monthFromField("2026-09", new Date("2026-12-07T00:00:00Z"))!;
  const header = ["(Child) ASIN", "Title", "SKU", "Units Ordered", "Ordered Product Sales"];
  // One made-up download of CPC's seller account: a CPC product, two MWC products and an ASIN no catalogue has.
  const grid = [header, ["B0MWCBTS01", "Tablecloth", "MWCB-CPC", "10", "$100.00"], ["B0MWCBTS02", "Pillow Insert", "MWCB-MWC", "4", "$40.00"], ["B0MWCBTS03", "Pillow Insert", "MWCB-MWC2", "2", "$20.00"], ["B0MWCBNONE", "Mystery", "", "1", "$5.00"]];

  const forCpc = await importBusinessReport({ brandId: "cotton-print-club", userId: user.id, fileName: "mwc-br-cpc.csv", month: september, grid });
  assert.ok(forCpc.ok);
  if (forCpc.ok) assert.deepEqual([forCpc.products, forCpc.units, forCpc.sales, forCpc.unmatched, forCpc.otherBrandRows, forCpc.otherBrandName], [2, 11, 105, ["B0MWCBNONE"], 2, "My Whimsical Corner"], "CPC keeps its product and the unknown ASIN; MWC's two wait for MWC's upload");

  const forMwc = await importBusinessReport({ brandId: "my-whimsical-corner", userId: user.id, fileName: "mwc-br-mwc.csv", month: september, grid });
  assert.ok(forMwc.ok);
  if (forMwc.ok) assert.deepEqual([forMwc.products, forMwc.matched, forMwc.units, forMwc.sales, forMwc.unmatched, forMwc.otherBrandRows, forMwc.otherBrandName], [2, 2, 6, 60, [], 2, "Cotton Print Club"], "MWC keeps only its own two products; the unknown ASIN is not saved again");

  const saved = await db.productMonthlySales.findMany({ where: { month: september, brandId: { in: ["cotton-print-club", "my-whimsical-corner"] } }, select: { brandId: true, childAsin: true, unitsOrdered: true } });
  assert.deepEqual(saved.map((row) => `${row.brandId}|${row.childAsin}`).sort(), ["cotton-print-club|B0MWCBNONE", "cotton-print-club|B0MWCBTS01", "my-whimsical-corner|B0MWCBTS02", "my-whimsical-corner|B0MWCBTS03"], "every row saved exactly once");
  assert.equal(saved.reduce((sum, row) => sum + row.unitsOrdered, 0), 17, "the all-brands total is the file's total, not more");

  // A file with none of MWC's products is refused for MWC (nothing would be saved), and nothing changes.
  const cpcOnly = await importBusinessReport({ brandId: "my-whimsical-corner", userId: user.id, fileName: "mwc-br-none.csv", month: september, grid: [header, grid[1], grid[4]] });
  assert.deepEqual(cpcOnly, { ok: false, error: "None of the products in this file are My Whimsical Corner's: they stay with Cotton Print Club, whose seller account lists them. Upload it under Cotton Print Club, or load My Whimsical Corner's products first." });
  assert.equal(await db.productMonthlySales.count({ where: { month: september, brandId: "my-whimsical-corner" } }), 2, "the refused file changed nothing");
});

test("MWC: an Attribution download from CPC's seller account leaves the other brand's creators out (never Other, never listed), and Ridhi still refuses it", async () => {
  const { importAttribution } = await import("@/lib/amazon-import");
  const { creatorCode } = await import("@/lib/amazon-reports");
  const user = await db.user.create({ data: { name: "mwc attribution", email: "mwc-attribution@example.com", passwordHash: "x", role: "admin" } });
  const campaignFor = (brandId: string) => db.campaign.create({ data: { name: `mwc attribution ${brandId}`, brandId, brief: "Gift.", nicheKeywords: [], negativeKeywords: [] } });
  const cpcCampaign = await campaignFor("cotton-print-club");
  const mwcCampaign = await campaignFor("my-whimsical-corner");
  const link = async (campaignId: string, handle: string, adGroupName: string) => {
    const creator = await makeCreator(campaignId, handle, { status: "content_posted" });
    await db.attributionLink.create({ data: { campaignCreatorId: creator.id, url: `https://www.amazon.com/dp/B0MWCATS01?maas=m_${handle}&ref_=aa_maas`, maas: `m_${handle}`, adGroupName, addedById: user.id } });
    return creator;
  };
  await link(cpcCampaign.id, "mwca_cpc_one", "MWCA CPC one");
  const mwcCreators = [];
  for (const handle of ["mwca_mwc_one", "mwca_mwc_two", "mwca_mwc_three", "mwca_mwc_four"]) mwcCreators.push(await link(mwcCampaign.id, handle, `MWCA ${handle}`));
  const header = ["Date", "Campaign", "Ad group", "Clicks", "Purchases", "Units sold", "Product sales"];
  // More MWC rows than CPC rows: three by MWC's saved names, one by an MWC creator's code at the end of a new name.
  const grid = [
    header,
    ["2026-11-03", "Q4", "MWCA CPC one", "50", "2", "2", "$60.00"],
    ["2026-11-03", "Q4", "MWCA mwca_mwc_one", "30", "1", "1", "$30.00"],
    ["2026-11-03", "Q4", "MWCA mwca_mwc_two", "20", "1", "1", "$25.00"],
    ["2026-11-03", "Q4", "MWCA mwca_mwc_three", "10", "1", "1", "$20.00"],
    ["2026-11-03", "Q4", `IG_@mwca_mwc_four_${creatorCode(mwcCreators[3].id)}`, "5", "1", "1", "$10.00"],
    ["2026-11-03", "Q4", "MWCA unknown name", "4", "0", "0", "$0.00"],
  ];

  const forCpc = await importAttribution({ brandId: "cotton-print-club", userId: user.id, fileName: "mwc-attr-cpc.csv", grid });
  assert.ok(forCpc.ok, forCpc.ok ? "" : forCpc.error);
  if (!forCpc.ok) return;
  assert.deepEqual([forCpc.matchedRows, forCpc.creators, forCpc.otherBrandRows, forCpc.otherBrandName], [1, 1, 4, "My Whimsical Corner"], "MWC's four rows do not make the file another brand's");
  assert.deepEqual(forCpc.unmatched.map((row) => row.adGroup), ["MWCA unknown name"], "MWC's creators are not offered to CPC to link");
  const cpcNames = await db.attributionNameStat.findMany({ where: { brandId: "cotton-print-club", import: { fileName: "mwc-attr-cpc.csv" } }, select: { nameKey: true } });
  assert.equal(cpcNames.length, 1, "only the unknown name is kept by name under CPC; MWC's rows are not summed as CPC's Other");

  const forMwc = await importAttribution({ brandId: "my-whimsical-corner", userId: user.id, fileName: "mwc-attr-mwc.csv", grid });
  assert.ok(forMwc.ok, forMwc.ok ? "" : forMwc.error);
  if (!forMwc.ok) return;
  // 7 Dec 2026: MWC is a guest on CPC's seller account, so the unknown name stays with CPC's upload only.
  assert.deepEqual([forMwc.matchedRows, forMwc.creators, forMwc.otherBrandRows, forMwc.otherBrandName], [4, 4, 2, "Cotton Print Club"]);
  assert.deepEqual(forMwc.unmatched, [], "neither CPC's creator nor the unknown name is listed under MWC");
  assert.equal(await db.attributionNameStat.count({ where: { brandId: "my-whimsical-corner", import: { fileName: "mwc-attr-mwc.csv" } } }), 0, "nothing kept by name under MWC: the unknown name is CPC's alone");
  const mwcSales = await db.attributionStat.aggregate({ where: { import: { fileName: "mwc-attr-mwc.csv" } }, _sum: { purchases: true } });
  assert.equal(mwcSales._sum.purchases, 4);

  // Only MWC's creators in the file: CPC is told to choose MWC, and nothing is saved.
  const onlyMwc = await importAttribution({ brandId: "cotton-print-club", userId: user.id, fileName: "mwc-attr-only.csv", grid: [header, grid[2], grid[3]] });
  assert.deepEqual(onlyMwc, { ok: false, error: "Every row in this file belongs to My Whimsical Corner's creators, not Cotton Print Club's. Choose My Whimsical Corner and upload it again." });
  assert.equal(await db.reportImport.count({ where: { fileName: "mwc-attr-only.csv" } }), 0);

  // Ridhi is another seller account: a file mostly of MWC's (and CPC's) creators is still refused there.
  assert.match((await importAttribution({ brandId: "ridhi", userId: user.id, fileName: "mwc-attr-ridhi.csv", grid }) as { error: string }).error, /Most rows in this file belong to Cotton Print Club's creators, not Ridhi Block Print's/);
});

test("MWC: taking a Creator Connections upload out touches only its own brand's rows; while another brand's rows still point at it, it is refused and nothing changes", async () => {
  const { importConnectionsFile, removeConnectionsImport } = await import("@/lib/creator-connections-import");
  const { CONTENT_HEADER, PERFORMANCE_HEADER } = await import("@/lib/creator-connections-file");
  const { moveMwcToOwnBrand } = await import("@/lib/mwc-move");
  const CPC = "cotton-print-club";
  const MWC = "my-whimsical-corner";
  const user = await db.user.create({ data: { name: "mwc remove admin", email: "mwc-remove@example.com", passwordHash: "x", role: "admin" } });
  await db.product.create({ data: { brandId: CPC, sku: "MWCR-1", asin: "B0MWCRMV01", title: "Tablecloth" } });
  const day = (date: string, name: string, sales: string) => [date, "US", "Active", "USD", "Refusal Test Campaign", "made-up subtitle", "01-Oct-2026", "31-Dec-2026", "25.0", "500", name, "B0MWCRMV01", "1.00", "10", "1", sales];
  const performance = await importConnectionsFile({ brandId: CPC, grid: [[...PERFORMANCE_HEADER], day("05-Oct-2026", "Refusal Test One", "10.00"), day("06-Oct-2026", "Refusal Test Two", "20.00")], fileName: "mwc-refusal.csv", userId: user.id });
  const content = await importConnectionsFile({ brandId: CPC, grid: [[...CONTENT_HEADER], ["Refusal Test Campaign", "Refusal Test One", "https://pin.it/refusal-one"], ["Refusal Test Campaign", "Refusal Test Two", "https://pin.it/refusal-two"]], fileName: "mwc-refusal-content.csv", userId: user.id });
  assert.ok(performance.ok && content.ok);
  const [performanceImport, contentImport] = await Promise.all(["mwc-refusal.csv", "mwc-refusal-content.csv"].map((fileName) => db.reportImport.findFirstOrThrow({ where: { fileName } })));

  // An older run of the deploy-day script moved one day row and one link to MWC but left them on CPC's uploads.
  await db.creatorConnectionsDay.updateMany({ where: { importId: performanceImport.id, creatorKey: "refusaltesttwo" }, data: { brandId: MWC } });
  await db.creatorConnectionsContent.updateMany({ where: { importId: contentImport.id, creatorKey: "refusaltesttwo" }, data: { brandId: MWC } });
  await db.creatorConnectionsMonth.updateMany({ where: { brandId: CPC, amazonCreatorName: "Refusal Test Two" }, data: { brandId: MWC } });
  const snapshot = async () => ({
    days: (await db.creatorConnectionsDay.findMany({ where: { campaignName: "Refusal Test Campaign" }, orderBy: { creatorKey: "asc" } })).map((row) => [row.brandId, row.creatorKey, row.importId]),
    content: (await db.creatorConnectionsContent.findMany({ where: { campaignName: "Refusal Test Campaign" }, orderBy: { creatorKey: "asc" } })).map((row) => [row.brandId, row.creatorKey, row.importId]),
    seen: await db.creatorConnectionsContentImport.count({ where: { importId: contentImport.id } }),
    months: (await db.creatorConnectionsMonth.findMany({ where: { amazonCreatorName: { startsWith: "Refusal Test" } }, orderBy: { amazonCreatorName: "asc" } })).map((row) => [row.brandId, row.amazonCreatorName, row.orders]),
    uploads: await db.reportImport.count({ where: { id: { in: [performanceImport.id, contentImport.id] } } }),
  });
  const before = await snapshot();
  assert.equal(await removeConnectionsImport({ importId: performanceImport.id, brandId: CPC, userId: user.id }), false, "CPC cannot take out an upload MWC's rows still need");
  assert.equal(await removeConnectionsImport({ importId: contentImport.id, brandId: CPC, userId: user.id }), false);
  assert.deepEqual(await snapshot(), before, "nothing changed: MWC's day row and link are still there, and CPC's too");

  // The fixed script gives MWC's rows an upload of their own; then each brand takes out only its own part.
  await moveMwcToOwnBrand(db, { apply: true });
  const mwcCopy = await db.reportImport.findFirstOrThrow({ where: { brandId: MWC, fileName: "mwc-refusal.csv" } });
  const mwcContentCopy = await db.reportImport.findFirstOrThrow({ where: { brandId: MWC, fileName: "mwc-refusal-content.csv" } });
  assert.equal(await db.creatorConnectionsDay.count({ where: { brandId: MWC, creatorKey: "refusaltesttwo", importId: mwcCopy.id } }), 1);
  assert.equal(await db.creatorConnectionsContentImport.count({ where: { importId: mwcContentCopy.id } }), 1, "the moved link's upload link points at MWC's copy");
  assert.ok(await removeConnectionsImport({ importId: performanceImport.id, brandId: CPC, userId: user.id }));
  assert.ok(await removeConnectionsImport({ importId: contentImport.id, brandId: CPC, userId: user.id }));
  const left = await snapshot();
  assert.deepEqual(left.days, [[MWC, "refusaltesttwo", mwcCopy.id]], "CPC's row went, MWC's stayed");
  assert.deepEqual(left.content, [[MWC, "refusaltesttwo", mwcContentCopy.id]]);
  assert.deepEqual(left.months.filter((row) => row[0] === CPC), [], "CPC's month for its row is gone with it");
  assert.ok(await removeConnectionsImport({ importId: mwcCopy.id, brandId: MWC, userId: user.id }));
  assert.ok(await removeConnectionsImport({ importId: mwcContentCopy.id, brandId: MWC, userId: user.id }));
  assert.deepEqual((await snapshot()).days, []);
  assert.deepEqual((await snapshot()).content, []);
});

test("MWC deploy-day move: campaigns decided as an upload decides them, moved rows get MWC's own copy of their upload, creators stay linked only inside MWC, a dry run changes nothing and a second run changes nothing", async () => {
  const { importConnectionsFile, campaignBrands, decideCampaignBrands, removeConnectionsImport } = await import("@/lib/creator-connections-import");
  const { CONTENT_HEADER, PERFORMANCE_HEADER } = await import("@/lib/creator-connections-file");
  const { recentConnectionsRows, recentContentLinks } = await import("@/lib/creator-connections-data");
  const { moveMwcToOwnBrand } = await import("@/lib/mwc-move");
  const CPC = "cotton-print-club";
  const MWC = "my-whimsical-corner";
  const user = await db.user.create({ data: { name: "mwc move admin", email: "mwc-move@example.com", passwordHash: "x", role: "admin" } });
  await db.product.createMany({
    data: [
      // Stored under CPC until the move: its name says Whimsical Corner, so it becomes MWC's.
      { brandId: CPC, sku: "MWCM-1", asin: "B0MWCMV001", title: "Pillow Insert", listingName: "My Whimsical Corner Move Test Insert" },
      { brandId: CPC, sku: "MWCM-2", asin: "B0MWCMV002", title: "Tablecloth", listingName: "CPC Move Test Tablecloth" },
    ],
  });
  const campaignFor = (brandId: string) => db.campaign.create({ data: { name: `mwc move ${brandId}`, brandId, brief: "Gift.", nicheKeywords: [], negativeKeywords: [] } });
  const mwcCampaign = await campaignFor(MWC);
  const cpcCampaign = await campaignFor(CPC);
  const inMwc = await makeCreator(mwcCampaign.id, "move_test_x");
  const onlyCpc = await makeCreator(cpcCampaign.id, "move_test_y");
  // CPC's people linked both names before MWC was a brand.
  await db.creatorConnectionsName.createMany({
    data: [
      { brandId: CPC, creatorKey: "movetestx", amazonCreatorName: "Move Test X", influencerId: inMwc.influencerId, decidedById: user.id },
      { brandId: CPC, creatorKey: "movetesty", amazonCreatorName: "Move Test Y", influencerId: onlyCpc.influencerId, decidedById: user.id },
    ],
  });

  // Uploaded under CPC before the move, so every row is CPC's for now.
  const holiday = "Holiday Move Test";
  const pillows = "Whimsical Corner Move Test Pillows";
  const day = (date: string, campaign: string, name: string, asin: string, sales: string) => [date, "US", "Active", "USD", campaign, "made-up subtitle", "01-Oct-2026", "31-Dec-2026", "25.0", "500", name, asin, "1.00", "10", "1", sales];
  const fileRows = [
    // Three rows of the MWC insert, two of the CPC tablecloth: by rows MWC's (by distinct products it was a tie).
    day("05-Oct-2026", holiday, "Move Test X", "B0MWCMV001", "10.00"),
    day("06-Oct-2026", holiday, "Move Test X", "B0MWCMV001", "10.00"),
    day("07-Oct-2026", holiday, "Move Test Y", "B0MWCMV001", "20.00"),
    day("05-Oct-2026", holiday, "Move Test Z", "B0MWCMV002", "30.00"),
    day("06-Oct-2026", holiday, "Move Test Z", "B0MWCMV002", "30.00"),
    // The name says Whimsical Corner, but most of its rows are CPC's tablecloth: an upload keeps it with CPC.
    day("08-Oct-2026", pillows, "Move Test Z", "B0MWCMV002", "40.00"),
    day("09-Oct-2026", pillows, "Move Test Z", "B0MWCMV002", "40.00"),
    day("09-Oct-2026", pillows, "Move Test Z", "B0MWCMV001", "5.00"),
  ];
  assert.ok((await importConnectionsFile({ brandId: CPC, grid: [[...PERFORMANCE_HEADER], ...fileRows], fileName: "mwc-move.csv", userId: user.id })).ok);
  const contentFile = (links: [string, string][]) => [[...CONTENT_HEADER], ...links.map(([name, url]) => [holiday, name, url])];
  assert.ok((await importConnectionsFile({ brandId: CPC, grid: contentFile([["Move Test X", "https://pin.it/move-x"], ["Move Test Y", "https://pin.it/move-y"]]), fileName: "mwc-move-content-1.csv", userId: user.id })).ok);
  assert.ok((await importConnectionsFile({ brandId: CPC, grid: contentFile([["Move Test X", "https://pin.it/move-x"]]), fileName: "mwc-move-content-2.csv", userId: user.id })).ok);
  const [perfImport, content1, content2] = await Promise.all(["mwc-move.csv", "mwc-move-content-1.csv", "mwc-move-content-2.csv"].map((fileName) => db.reportImport.findFirstOrThrow({ where: { fileName } })));
  assert.deepEqual([perfImport.brandId, content1.brandId, content2.brandId], [CPC, CPC, CPC]);
  // 7 Dec 2026: a Business Report month uploaded under CPC before the move, with both products in it (a made-up month no other test uses).
  const { importBusinessReport, monthFromField } = await import("@/lib/amazon-import");
  const businessMonth = monthFromField("2025-03", new Date("2026-12-07T00:00:00Z"))!;
  const business = await importBusinessReport({ brandId: CPC, userId: user.id, fileName: "mwc-business-move.csv", month: businessMonth, grid: [["(Child) ASIN", "Title", "SKU", "Units Ordered", "Ordered Product Sales"], ["B0MWCMV001", "Pillow Insert", "MWCM-1", "3", "$30.00"], ["B0MWCMV002", "Tablecloth", "MWCM-2", "5", "$50.00"]] });
  assert.ok(business.ok && business.products === 2);
  const cpcBusiness = await db.reportImport.findFirstOrThrow({ where: { brandId: CPC, kind: "business", fileName: "mwc-business-move.csv" } });

  // A dry run says what it would do and changes nothing.
  const state = async () => ({
    days: (await db.creatorConnectionsDay.findMany({ where: { campaignName: { in: [holiday, pillows] } }, orderBy: [{ day: "asc" }, { campaignName: "asc" }, { creatorKey: "asc" }, { asin: "asc" }] })).map((row) => `${row.brandId}|${row.campaignName}|${row.creatorKey}|${row.importId}`),
    content: (await db.creatorConnectionsContent.findMany({ where: { campaignName: holiday }, orderBy: { url: "asc" } })).map((row) => `${row.brandId}|${row.url}|${row.importId}`),
    seen: (await db.creatorConnectionsContentImport.findMany({ where: { content: { campaignName: holiday } }, orderBy: [{ contentId: "asc" }, { importId: "asc" }] })).map((row) => `${row.contentId}|${row.importId}`),
    months: (await db.creatorConnectionsMonth.findMany({ where: { amazonCreatorName: { startsWith: "Move Test" } }, orderBy: [{ brandId: "asc" }, { amazonCreatorName: "asc" }] })).map((row) => `${row.brandId}|${row.amazonCreatorName}|${row.orders}|${row.influencerId}|${row.campaignCreatorId}`),
    names: (await db.creatorConnectionsName.findMany({ where: { creatorKey: { startsWith: "movetest" } }, orderBy: [{ brandId: "asc" }, { creatorKey: "asc" }] })).map((row) => `${row.brandId}|${row.creatorKey}|${row.influencerId}`),
    uploads: (await db.reportImport.findMany({ where: { fileName: { startsWith: "mwc-move" } }, orderBy: [{ brandId: "asc" }, { fileName: "asc" }] })).map((row) => `${row.brandId}|${row.fileName}`),
    products: (await db.product.findMany({ where: { sku: { startsWith: "MWCM-" } }, orderBy: { sku: "asc" } })).map((row) => `${row.sku}|${row.brandId}`),
  });
  const before = await state();
  const lines: string[] = [];
  const dry = await moveMwcToOwnBrand(db, { apply: false, log: (line) => lines.push(line) });
  assert.deepEqual(await state(), before, "the dry run changed nothing");
  assert.ok(dry.campaigns.includes(holiday) && !dry.campaigns.includes(pillows), "Holiday is MWC's by its rows; Pillows stays CPC's though its name says Whimsical Corner");
  assert.ok(lines.some((line) => line.includes("would be copied under MWC")) && lines.some((line) => line.includes('"mwc-move.csv"')), "the dry run lists the uploads it would copy");

  // The move decides exactly as an upload of the same file does once the products are MWC's.
  const applied = await moveMwcToOwnBrand(db, { apply: true });
  const ours = (names: string[]) => names.filter((name) => [holiday, pillows].includes(name));
  assert.deepEqual({ ...applied, campaigns: ours(applied.campaigns) }, { ...dry, campaigns: ours(dry.campaigns) }, "the run did what the dry run said");
  const asUploaded = await campaignBrands(MWC, fileRows.map((row) => ({ campaignName: row[4], asin: row[11] })));
  assert.deepEqual([asUploaded.get(holiday.toLowerCase()), asUploaded.get(pillows.toLowerCase())], [MWC, CPC], "a later upload of the same file agrees with the move");

  // (1) MWC's rows point at MWC's own copy of each upload; CPC's rows keep CPC's.
  const mwcPerf = await db.reportImport.findFirstOrThrow({ where: { brandId: MWC, fileName: "mwc-move.csv" } });
  const [mwcContent1, mwcContent2] = await Promise.all(["mwc-move-content-1.csv", "mwc-move-content-2.csv"].map((fileName) => db.reportImport.findFirstOrThrow({ where: { brandId: MWC, fileName } })));
  assert.deepEqual(
    [mwcPerf.kind, mwcPerf.periodStart.getTime(), mwcPerf.periodEnd.getTime(), mwcPerf.createdAt.getTime(), mwcPerf.rows],
    ["connections", perfImport.periodStart.getTime(), perfImport.periodEnd.getTime(), perfImport.createdAt.getTime(), 5],
  );
  assert.equal(mwcContent1.kind, "connections_content");
  const days = await db.creatorConnectionsDay.findMany({ where: { campaignName: { in: [holiday, pillows] } } });
  assert.ok(days.filter((row) => row.campaignName === holiday).every((row) => row.brandId === MWC && row.importId === mwcPerf.id), "Holiday's day rows are MWC's, on MWC's upload");
  assert.ok(days.filter((row) => row.campaignName === pillows).every((row) => row.brandId === CPC && row.importId === perfImport.id), "Pillows' rows stay on CPC's upload");
  const linkX = await db.creatorConnectionsContent.findFirstOrThrow({ where: { url: "https://pin.it/move-x" }, include: { imports: true } });
  assert.deepEqual([linkX.brandId, linkX.importId, linkX.imports.map((row) => row.importId).sort()], [MWC, mwcContent1.id, [mwcContent1.id, mwcContent2.id].sort()], "the link and both of its upload links point at MWC's copies");
  assert.equal(await db.reportImport.count({ where: { id: { in: [perfImport.id, content1.id, content2.id] } } }), 3, "nothing deleted: CPC's uploads stay");
  assert.equal(await db.creatorConnectionsContentImport.count({ where: { importId: { in: [content1.id, content2.id] } } }), 0);
  // 7 Dec 2026: the moved Business Report row points at MWC's own copy of the upload, so MWC's report status finds it.
  const mwcBusiness = await db.reportImport.findFirstOrThrow({ where: { brandId: MWC, kind: "business", fileName: "mwc-business-move.csv" } });
  assert.deepEqual(
    [mwcBusiness.periodStart.getTime(), mwcBusiness.periodEnd.getTime(), mwcBusiness.createdAt.getTime(), mwcBusiness.importedById, mwcBusiness.rows],
    [cpcBusiness.periodStart.getTime(), cpcBusiness.periodEnd.getTime(), cpcBusiness.createdAt.getTime(), cpcBusiness.importedById, 1],
  );
  const businessRows = await db.productMonthlySales.findMany({ where: { month: businessMonth, childAsin: { in: ["B0MWCMV001", "B0MWCMV002"] } }, orderBy: { childAsin: "asc" } });
  assert.deepEqual(businessRows.map((row) => [row.childAsin, row.brandId, row.importId]), [["B0MWCMV001", MWC, mwcBusiness.id], ["B0MWCMV002", CPC, cpcBusiness.id]], "MWC's row is on MWC's upload; CPC's stays on CPC's");
  assert.ok(applied.salesRepointed >= 1 && applied.businessRows >= 1);

  // (2) A creator stays linked under MWC only when they are in an MWC campaign.
  const mwcNames = await db.creatorConnectionsName.findMany({ where: { brandId: MWC, creatorKey: { startsWith: "movetest" } }, orderBy: { creatorKey: "asc" } });
  assert.deepEqual(mwcNames.map((row) => [row.creatorKey, row.influencerId]), [["movetestx", inMwc.influencerId], ["movetesty", null]], "Y is only in a CPC campaign: copied not linked, for an MWC teammate to link");
  assert.ok(applied.namesLeftUnlinked >= 1 && applied.monthsLeftUnlinked >= 1);
  const monthFor = (brandId: string, name: string) => db.creatorConnectionsMonth.findFirstOrThrow({ where: { brandId, amazonCreatorName: name } });
  const [monthX, monthY, mwcZ, cpcZ] = await Promise.all([monthFor(MWC, "Move Test X"), monthFor(MWC, "Move Test Y"), monthFor(MWC, "Move Test Z"), monthFor(CPC, "Move Test Z")]);
  assert.deepEqual([monthX.influencerId, monthX.campaignCreatorId, monthX.orders], [inMwc.influencerId, inMwc.id, 2], "X's month moved whole, linked to X's MWC campaign");
  assert.deepEqual([monthY.influencerId, monthY.campaignCreatorId], [null, null], "Y's month moved but is not linked to a creator outside MWC");
  assert.deepEqual([mwcZ.orders, Number(mwcZ.salesUsd), cpcZ.orders, Number(cpcZ.salesUsd)], [2, 60, 3, 85], "Z's month is split: Holiday's part to MWC, Pillows' part stays with CPC");
  assert.equal(await db.creatorConnectionsName.count({ where: { brandId: CPC, creatorKey: { in: ["movetestx", "movetesty"] }, influencerId: { not: null } } }), 2, "CPC keeps its own decisions");

  // (3) A second run changes nothing.
  const afterFirst = await state();
  const again = await moveMwcToOwnBrand(db, { apply: true });
  assert.deepEqual(await state(), afterFirst);
  assert.deepEqual(
    [again.products, again.dayRows, again.contentLinks, again.monthsMoved, again.monthsSplit, again.namesCopied, again.uploadsCopied, again.dayRowsRepointed, again.contentRepointed, again.uploadLinksRepointed, again.businessRows, again.salesRepointed],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  );

  // (4) MWC's page names only creators inside MWC, even for a link made before this fix (an older run's copy).
  await db.creatorConnectionsName.update({ where: { brandId_creatorKey: { brandId: MWC, creatorKey: "movetesty" } }, data: { influencerId: onlyCpc.influencerId } });
  await db.creatorConnectionsMonth.update({ where: { id: monthY.id }, data: { influencerId: onlyCpc.influencerId } });
  const links = (await recentContentLinks([MWC], 500)).rows.filter((row) => row.campaignName === holiday);
  assert.deepEqual(links.map((row) => [row.url, row.influencer?.id ?? null]).sort(), [["https://pin.it/move-x", inMwc.influencerId], ["https://pin.it/move-y", null]]);
  const months = (await recentConnectionsRows([MWC, CPC], 500)).filter((row) => row.amazonCreatorName.startsWith("Move Test"));
  const shown = (brandId: string, name: string) => months.find((row) => row.brandId === brandId && row.amazonCreatorName === name);
  assert.equal(shown(MWC, "Move Test X")?.influencer?.name, "Person move_test_x");
  assert.deepEqual([shown(MWC, "Move Test Y")?.influencerId, shown(MWC, "Move Test Y")?.influencer], [null, null], "Y is not named on MWC's page");
  await db.creatorConnectionsName.update({ where: { brandId_creatorKey: { brandId: MWC, creatorKey: "movetesty" } }, data: { influencerId: null } });
  await db.creatorConnectionsMonth.update({ where: { id: monthY.id }, data: { influencerId: null } });

  // (5) The shared decision is the same whatever order the rows come in.
  const decide = (rows: { campaignName: string; asin?: string }[], products: { asin: string; brandId: string }[]) =>
    decideCampaignBrands({ account: CPC, onAccount: [CPC, MWC], rows, products, saved: [] }).get("tie test");
  const tieRows = [{ campaignName: "Tie Test", asin: "B0TIE00001" }, { campaignName: "Tie Test", asin: "B0TIE00002" }];
  const tieProducts = [{ asin: "B0TIE00001", brandId: MWC }, { asin: "B0TIE00002", brandId: CPC }];
  assert.equal(decide(tieRows, tieProducts), CPC, "a tie is no majority: the account's owner");
  assert.equal(decide([...tieRows].reverse(), [...tieProducts].reverse()), CPC, "same answer in the other order");
  assert.equal(decide([{ campaignName: "Tie Test", asin: "B0TIE00001" }], [{ asin: "B0TIE00001", brandId: MWC }, { asin: "B0TIE00001", brandId: CPC }]), CPC, "a product under both brands votes for neither");
  assert.equal(
    decideCampaignBrands({ account: CPC, onAccount: [CPC, MWC], rows: [{ campaignName: "Saved Test" }], products: [], saved: [{ brandId: MWC, campaignName: "Saved Test", rows: 3 }, { brandId: CPC, campaignName: "saved test", rows: 1 }] }).get("saved test"),
    MWC,
    "saved under both: the brand with more rows",
  );
  // 7 Dec 2026: where a campaign is saved wins over its products and its name; those decide only for a new campaign.
  const mwcRows = [{ campaignName: "Whimsical Corner Saved Test", asin: "B0TIE00001" }, { campaignName: "Whimsical Corner Saved Test", asin: "B0TIE00001" }];
  assert.equal(
    decideCampaignBrands({ account: CPC, onAccount: [CPC, MWC], rows: mwcRows, products: [{ asin: "B0TIE00001", brandId: MWC }], saved: [{ brandId: CPC, campaignName: "whimsical corner saved test", rows: 1 }] }).get("whimsical corner saved test"),
    CPC,
    "saved under CPC: stays CPC's though its products and name say MWC",
  );
  assert.equal(decideCampaignBrands({ account: CPC, onAccount: [CPC, MWC], rows: mwcRows, products: [{ asin: "B0TIE00001", brandId: MWC }], saved: [] }).get("whimsical corner saved test"), MWC, "never saved: products decide");

  // Clean up through the portal's own removal, brand by brand.
  for (const found of await db.reportImport.findMany({ where: { fileName: { startsWith: "mwc-move" } }, orderBy: { createdAt: "desc" } })) {
    assert.ok(await removeConnectionsImport({ importId: found.id, brandId: found.brandId as typeof CPC, userId: user.id }), found.fileName);
  }
  assert.equal(await db.creatorConnectionsDay.count({ where: { campaignName: { in: [holiday, pillows] } } }), 0);
});

test("MWC (7 Dec 2026): an Attribution upload under MWC keeps only rows of MWC's own links: unknown names and names marked Not a creator stay with CPC's upload", async () => {
  const { importAttribution } = await import("@/lib/amazon-import");
  const CPC = "cotton-print-club";
  const MWC = "my-whimsical-corner";
  const user = await db.user.create({ data: { name: "mwc guest attribution", email: "mwc-guest-attr@example.com", passwordHash: "x", role: "admin" } });
  const mwcCampaign = await db.campaign.create({ data: { name: "mwc guest attribution", brandId: MWC, brief: "Gift.", nicheKeywords: [], negativeKeywords: [] } });
  const creator = await makeCreator(mwcCampaign.id, "mwcg_one", { status: "content_posted" });
  await db.attributionLink.create({ data: { campaignCreatorId: creator.id, url: "https://www.amazon.com/dp/B0MWCGTS01?maas=m_mwcg&ref_=aa_maas", maas: "m_mwcg", adGroupName: "MWCG creator one", addedById: user.id } });
  // A promotion MWC's people marked Not a creator: still not kept under MWC, as CPC's upload of the same report keeps it.
  await db.attributionNotCreator.create({ data: { brandId: MWC, nameKey: "mwcg promotion", name: "MWCG promotion", markedById: user.id } });
  const header = ["Date", "Campaign", "Ad group", "Clicks", "Purchases", "Units sold", "Product sales"];
  const grid = [
    header,
    ["2026-11-10", "Q4", "MWCG creator one", "30", "2", "2", "$40.00"],
    ["2026-11-10", "Q4", "MWCG promotion", "100", "5", "5", "$90.00"],
    ["2026-11-10", "Q4", "MWCG unknown name", "7", "1", "1", "$15.00"],
  ];
  const forMwc = await importAttribution({ brandId: MWC, userId: user.id, fileName: "mwc-guest-attr-mwc.csv", grid });
  assert.ok(forMwc.ok, forMwc.ok ? "" : forMwc.error);
  if (!forMwc.ok) return;
  assert.deepEqual([forMwc.matchedRows, forMwc.otherCampaigns, forMwc.unmatched, forMwc.otherBrandRows, forMwc.otherBrandName], [1, 0, [], 2, "Cotton Print Club"]);
  assert.equal(await db.attributionNameStat.count({ where: { brandId: MWC, nameKey: { startsWith: "mwcg" } } }), 0, "no rows kept by name under MWC");
  const forCpc = await importAttribution({ brandId: CPC, userId: user.id, fileName: "mwc-guest-attr-cpc.csv", grid });
  assert.ok(forCpc.ok, forCpc.ok ? "" : forCpc.error);
  if (!forCpc.ok) return;
  assert.deepEqual([forCpc.matchedRows, forCpc.otherBrandRows, forCpc.otherBrandName], [0, 1, "My Whimsical Corner"], "CPC leaves MWC's creator out");
  const cpcKept = await db.attributionNameStat.findMany({ where: { brandId: CPC, nameKey: { startsWith: "mwcg" } }, select: { nameKey: true, purchases: true } });
  assert.deepEqual(cpcKept.map((row) => row.nameKey).sort(), ["mwcg promotion", "mwcg unknown name"], "the other two rows are kept once, under CPC");
  const linked = await db.attributionStat.aggregate({ where: { import: { fileName: { startsWith: "mwc-guest-attr" } } }, _sum: { purchases: true } });
  assert.equal((linked._sum.purchases ?? 0) + cpcKept.reduce((sum, row) => sum + row.purchases, 0), 8, "the all-brands total is the file's total, not more");
  // A file with none of MWC's links is refused for MWC, and nothing is saved.
  const none = await importAttribution({ brandId: MWC, userId: user.id, fileName: "mwc-guest-attr-none.csv", grid: [header, grid[2], grid[3]] });
  assert.deepEqual(none, { ok: false, error: "None of the rows in this file match My Whimsical Corner's creator links: they stay with Cotton Print Club, whose seller account the file comes from. Upload it under Cotton Print Club, or link My Whimsical Corner's creators first." });
  assert.equal(await db.reportImport.count({ where: { fileName: "mwc-guest-attr-none.csv" } }), 0);
});

test("MWC (7 Dec 2026): a Creator Connections campaign stays under the brand it was first saved under, so the newest file always replaces its rows and no campaign is split between CPC and MWC", async () => {
  const { importConnectionsFile, removeConnectionsImport } = await import("@/lib/creator-connections-import");
  const { CONTENT_HEADER, PERFORMANCE_HEADER } = await import("@/lib/creator-connections-file");
  const CPC = "cotton-print-club";
  const MWC = "my-whimsical-corner";
  const user = await db.user.create({ data: { name: "mwc saved admin", email: "mwc-saved@example.com", passwordHash: "x", role: "admin" } });
  await db.product.createMany({
    data: [
      { brandId: MWC, sku: "MWCS-1", asin: "B0MWCSV001", title: "Pillow Insert" },
      { brandId: CPC, sku: "MWCS-2", asin: "B0MWCSV002", title: "Tablecloth" },
    ],
  });
  const day = (date: string, campaign: string, name: string, asin: string, sales: string) => [date, "US", "Active", "USD", campaign, "made-up subtitle", "01-Oct-2026", "31-Dec-2026", "25.0", "500", name, asin, "1.00", "10", "1", sales];
  const brandsOf = async (campaign: string) => [
    ...new Set([
      ...(await db.creatorConnectionsDay.findMany({ where: { campaignName: campaign }, select: { brandId: true } })).map((row) => row.brandId),
      ...(await db.creatorConnectionsContent.findMany({ where: { campaignName: campaign }, select: { brandId: true } })).map((row) => row.brandId),
    ]),
  ];

  // (1) Saved under MWC by its products; a later file for the same days now mostly has CPC's product.
  const replace = "Saved Replace Test";
  const first = await importConnectionsFile({ brandId: MWC, grid: [[...PERFORMANCE_HEADER], day("12-Oct-2026", replace, "Saved Test A", "B0MWCSV001", "10.00"), day("13-Oct-2026", replace, "Saved Test A", "B0MWCSV001", "10.00")], fileName: "mwc-saved-1.csv", userId: user.id });
  assert.ok(first.ok && first.shape === "performance" && first.rows === 2, first.ok ? "" : first.error);
  const corrected = [[...PERFORMANCE_HEADER], day("12-Oct-2026", replace, "Saved Test A", "B0MWCSV002", "15.00"), day("13-Oct-2026", replace, "Saved Test A", "B0MWCSV002", "15.00"), day("13-Oct-2026", replace, "Saved Test B", "B0MWCSV001", "5.00")];
  assert.deepEqual(
    await importConnectionsFile({ brandId: CPC, grid: corrected, fileName: "mwc-saved-2-cpc.csv", userId: user.id }),
    { ok: false, error: "Every campaign in this file is My Whimsical Corner's, not Cotton Print Club's. Choose My Whimsical Corner and upload it again." },
    "the saved brand wins over the product count",
  );
  const second = await importConnectionsFile({ brandId: MWC, grid: corrected, fileName: "mwc-saved-2.csv", userId: user.id });
  assert.ok(second.ok && second.shape === "performance");
  if (second.ok && second.shape === "performance") assert.deepEqual([second.rows, second.replaced], [3, 2], "the newest file replaced the earlier rows for those days");
  assert.deepEqual(await brandsOf(replace), [MWC], "never split between the two brands");
  const sales = await db.creatorConnectionsDay.aggregate({ where: { campaignName: replace }, _sum: { salesUsd: true } });
  assert.equal(Number(sales._sum.salesUsd), 35, "counted once: only the newest file's figures");

  // (2) First seen through its content file (no products, no MWC words): CPC's, and its sales later stay with CPC too.
  const contentFirst = "Content First Test";
  assert.ok((await importConnectionsFile({ brandId: CPC, grid: [[...CONTENT_HEADER], [contentFirst, "Saved Test C", "https://pin.it/content-first"]], fileName: "mwc-saved-content.csv", userId: user.id })).ok);
  const mwcSales = [[...PERFORMANCE_HEADER], day("14-Oct-2026", contentFirst, "Saved Test C", "B0MWCSV001", "20.00")];
  assert.equal((await importConnectionsFile({ brandId: MWC, grid: mwcSales, fileName: "mwc-saved-3-mwc.csv", userId: user.id })).ok, false, "MWC's products do not take a campaign CPC already has");
  assert.ok((await importConnectionsFile({ brandId: CPC, grid: mwcSales, fileName: "mwc-saved-3.csv", userId: user.id })).ok);
  assert.deepEqual(await brandsOf(contentFirst), [CPC], "content and sales under one brand");

  // (3) A new campaign whose sales come first goes by its products, and its content follows it.
  const salesFirst = "Sales First Test";
  assert.ok((await importConnectionsFile({ brandId: MWC, grid: [[...PERFORMANCE_HEADER], day("15-Oct-2026", salesFirst, "Saved Test D", "B0MWCSV001", "25.00")], fileName: "mwc-saved-4.csv", userId: user.id })).ok);
  const content = [[...CONTENT_HEADER], [salesFirst, "Saved Test D", "https://pin.it/sales-first"]];
  assert.equal((await importConnectionsFile({ brandId: CPC, grid: content, fileName: "mwc-saved-5-cpc.csv", userId: user.id })).ok, false, "the content file has no products, but the campaign is MWC's already");
  assert.ok((await importConnectionsFile({ brandId: MWC, grid: content, fileName: "mwc-saved-5.csv", userId: user.id })).ok);
  assert.deepEqual(await brandsOf(salesFirst), [MWC]);

  for (const found of await db.reportImport.findMany({ where: { fileName: { startsWith: "mwc-saved" } }, orderBy: { createdAt: "desc" } })) {
    assert.ok(await removeConnectionsImport({ importId: found.id, brandId: found.brandId as typeof CPC, userId: user.id }), found.fileName);
  }
});

test("MCF (7 Dec 2026): a seller account's own app keys work without the shared ones, and its brands (MWC with CPC's) sign in with that account's app", async () => {
  const { mcfConfigured, getOrder } = await import("@/lib/mcf");
  const names = ["SPAPI_LWA_CLIENT_ID", "SPAPI_LWA_CLIENT_SECRET", "SPAPI_LWA_CLIENT_ID_COTTON_PRINT_CLUB", "SPAPI_LWA_CLIENT_SECRET_COTTON_PRINT_CLUB", "SPAPI_LWA_CLIENT_ID_RIDHI", "SPAPI_LWA_CLIENT_SECRET_RIDHI", "SPAPI_REFRESH_TOKEN_COTTON_PRINT_CLUB"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    delete process.env.SPAPI_LWA_CLIENT_ID;
    delete process.env.SPAPI_LWA_CLIENT_SECRET;
    delete process.env.SPAPI_LWA_CLIENT_ID_RIDHI;
    delete process.env.SPAPI_LWA_CLIENT_SECRET_RIDHI;
    Object.assign(process.env, { SPAPI_LWA_CLIENT_ID_COTTON_PRINT_CLUB: "cpc-client", SPAPI_LWA_CLIENT_SECRET_COTTON_PRINT_CLUB: "cpc-secret", SPAPI_REFRESH_TOKEN_COTTON_PRINT_CLUB: "test-refresh" });
    assert.equal(mcfConfigured("cotton-print-club"), true);
    assert.equal(mcfConfigured("my-whimsical-corner"), true, "MWC ships from CPC's seller account, with its app");
    assert.equal(mcfConfigured("ridhi"), false, "CPC's app is never used for Ridhi's account");
    process.env.SPAPI_LWA_CLIENT_ID_RIDHI = "ridhi-client";
    assert.equal(mcfConfigured("ridhi"), false, "an app id without its secret is not enough");
    process.env.SPAPI_LWA_CLIENT_SECRET_RIDHI = "ridhi-secret";
    assert.equal(mcfConfigured("ridhi"), true);

    const signIns = spapi.lwaClients.length;
    assert.equal(await getOrder("cotton-print-club", "CGE-KEYTEST-1"), null, "signed in and asked: Amazon has no such order");
    assert.equal(await getOrder("my-whimsical-corner", "CGE-KEYTEST-2"), null);
    assert.deepEqual(spapi.lwaClients.slice(signIns), [{ id: "cpc-client", secret: "cpc-secret" }, { id: "cpc-client", secret: "cpc-secret" }], "both brands signed in with CPC's own app");
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
  assert.equal(mcfConfigured("cotton-print-club"), false, "restored: CPC has no keys in the other tests");
  assert.equal(mcfConfigured("ridhi"), true);
});

/* --------------------------------------------------------------------------
 * Amazon Creator Connections (7 Dec 2026): creators added by their Amazon storefront handle alone, campaigns
 * marked as Creator Connections campaigns, and the Amazon messages. All names and handles below are made up.
 * ------------------------------------------------------------------------ */

test("Amazon handle: @name, name and storefront links all give the handle; junk gives nothing", async () => {
  const { normalizeAmazonHandle, amazonStorefrontUrl } = await import("@/lib/amazon-handle");
  assert.equal(normalizeAmazonHandle("@Maya.Home"), "maya.home");
  assert.equal(normalizeAmazonHandle("maya_home"), "maya_home");
  assert.equal(normalizeAmazonHandle("amazon.com/shop/mayahome"), "mayahome");
  assert.equal(normalizeAmazonHandle("www.amazon.com/shop/MayaHome/"), "mayahome");
  assert.equal(normalizeAmazonHandle("https://www.amazon.com/shop/mayahome?ref=cm_sw_r_cp_ud_aipsfshop&listId=X"), "mayahome");
  assert.equal(normalizeAmazonHandle("amazon.com/shop/influencer-abc123"), "influencer-abc123");
  assert.equal(normalizeAmazonHandle("https://www.amazon.co.uk/shop/maya-home"), "maya-home");
  for (const junk of ["", "   ", "@", "a", "maya home", "https://www.instagram.com/mayahome/", "https://www.amazon.com/dp/B0TEST0001", "amazon.com/shop/", "not a handle!", "https://evil.example/shop/maya", null, undefined]) {
    assert.equal(normalizeAmazonHandle(junk), null, String(junk));
  }
  assert.equal(amazonStorefrontUrl("mayahome"), "https://www.amazon.com/shop/mayahome");
});

test("Add creator: an Amazon handle alone is enough, the same handle is the same person, and one brand cannot reach into another", async () => {
  const { addCreator, checkAmazonHandleEdit } = await import("@/lib/add-creator");
  const { allowed, viewed } = await import("@/lib/brand-scope");
  const { isAmazonCreator } = await import("@/lib/channels");
  const RIDHI = "ridhi";
  const CPC = "cotton-print-club";
  const person = (name: string) => db.user.create({ data: { name, email: `${name}@amazon-add.example`, passwordHash: "x" } });
  const [aditi, yahika] = await Promise.all([person("aditi-amz"), person("yahika-amz")]);
  const onCpc = { id: aditi.id, brandId: CPC, viewBrand: CPC };
  const onRidhi = { id: yahika.id, brandId: RIDHI, viewBrand: RIDHI };
  const campaign = (name: string, brandId: string) => db.campaign.create({ data: { name, brandId, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } });
  const [cpcCampaign, ridhiCampaign] = await Promise.all([campaign("AMZ add CPC", CPC), campaign("AMZ add Ridhi", RIDHI)]);
  const base = { url: "", amazonHandle: "", name: null, email: null, location: null, campaignId: cpcCampaign.id };

  // Neither a profile link nor an Amazon handle: a clear message, nothing written.
  const none = await addCreator(base, { userId: aditi.id, scope: allowed(onCpc) });
  assert.deepEqual(none, { ok: false, error: "Paste a profile link or type their Amazon handle. One of the two is needed." });
  const junk = await addCreator({ ...base, amazonHandle: "not a handle!" }, { userId: aditi.id, scope: allowed(onCpc) });
  assert.equal(junk.ok, false);

  // The Amazon handle alone: a new creator with no social profile, in the campaign, a Creator Connections creator.
  const added = await addCreator({ ...base, amazonHandle: "https://www.amazon.com/shop/AmzOnlyMaya?ref=x", name: "Maya Amazon" }, { userId: aditi.id, scope: allowed(onCpc) });
  assert.ok(added.ok && !added.existed);
  const maya = await db.influencer.findUniqueOrThrow({ where: { id: added.influencerId }, include: { profiles: true, campaigns: true } });
  assert.deepEqual([maya.name, maya.amazonHandle, maya.profiles.length, maya.campaigns.map((link) => link.campaignId)], ["Maya Amazon", "amzonlymaya", 0, [cpcCampaign.id]]);
  assert.equal(isAmazonCreator(maya), true, "an Amazon handle makes them a Creator Connections creator");

  // The same handle typed again, in any spelling: the same person, never a twin.
  const again = await addCreator({ ...base, amazonHandle: "@AMZONLYMAYA" }, { userId: aditi.id, scope: allowed(onCpc) });
  assert.ok(again.ok && again.existed && again.influencerId === maya.id);
  assert.equal(await db.influencer.count({ where: { amazonHandle: "amzonlymaya" } }), 1);
  // A profile link with the same Amazon handle: the profile is added to her, not a new person.
  const withProfile = await addCreator({ ...base, url: "https://www.instagram.com/amz_maya_ig/", amazonHandle: "amzonlymaya" }, { userId: aditi.id, scope: allowed(onCpc) });
  assert.ok(withProfile.ok && withProfile.influencerId === maya.id);
  assert.deepEqual((await db.socialProfile.findMany({ where: { influencerId: maya.id } })).map((p) => p.handle), ["amz_maya_ig"]);

  // Brand isolation: a Ridhi-only person cannot put anyone in a CPC campaign, cannot open or edit the CPC creator,
  // and a clash with a CPC creator's handle never names her.
  const intoCpc = await addCreator({ ...base, amazonHandle: "amz_ridhi_try" }, { userId: yahika.id, scope: allowed(onRidhi) });
  assert.deepEqual(intoCpc, { ok: false, error: "That campaign no longer exists." });
  assert.equal(await db.influencer.count({ where: { amazonHandle: "amz_ridhi_try" } }), 0);
  const noCampaign = await addCreator({ ...base, campaignId: null, amazonHandle: "amz_ridhi_try" }, { userId: yahika.id, scope: allowed(onRidhi) });
  assert.equal(noCampaign.ok, false, "someone tied to a brand must choose a campaign");
  assert.equal(await db.influencer.findFirst({ where: { id: maya.id, ...allowed(onRidhi).influencers } }), null, "the CPC creator is not found from Ridhi");
  assert.equal(await db.influencer.count({ where: { amazonHandle: "amzonlymaya", ...viewed(onRidhi).influencers } }), 0, "nor her Amazon handle");
  const ridhiOwn = await addCreator({ ...base, campaignId: ridhiCampaign.id, amazonHandle: "amz_ridhi_own" }, { userId: yahika.id, scope: allowed(onRidhi) });
  assert.ok(ridhiOwn.ok);
  const clash = await checkAmazonHandleEdit(ridhiOwn.influencerId, "amzonlymaya", allowed(onRidhi));
  assert.deepEqual(clash, { ok: false, error: "Amazon @amzonlymaya already belongs to another creator in the portal." }, "the other brand's creator is not named");
  const clashSeen = await checkAmazonHandleEdit(ridhiOwn.influencerId, "amzonlymaya", allowed({ id: aditi.id, brandId: null, viewBrand: null }));
  assert.deepEqual(clashSeen, { ok: false, error: "Amazon @amzonlymaya already belongs to Maya Amazon." });
  assert.deepEqual(await checkAmazonHandleEdit(ridhiOwn.influencerId, "", allowed(onRidhi)), { ok: true, handle: null }, "blank clears it");
  assert.deepEqual(await checkAmazonHandleEdit(ridhiOwn.influencerId, "amazon.com/shop/amz_ridhi_new", allowed(onRidhi)), { ok: true, handle: "amz_ridhi_new" });
  // The edit action finds the creator through the person's own brand before it reads the handle.
  const actions = readFileSync("src/actions/influencers.ts", "utf8");
  const update = actions.slice(actions.indexOf("export async function updateInfluencer"));
  assert.ok(update.indexOf("...scope.influencers") > 0 && update.indexOf("...scope.influencers") < update.indexOf("checkAmazonHandleEdit("), "update: inside the brand first");
  assert.ok(actions.includes("addCreator(") && actions.includes("scope: allowed(user)"), "Add creator uses the person's brand scope");
});

test("CSV import: a row with only an Amazon handle adds the creator once, and the same handle later links to them", async () => {
  const { importCreators } = await import("@/lib/creator-import");
  const { parseCreatorCsv } = await import("@/lib/csv");
  const { allowed } = await import("@/lib/brand-scope");
  const user = await db.user.create({ data: { name: "csv amz", email: "csv-amz@example.com", passwordHash: "x" } });
  const CPC = "cotton-print-club";
  const [mine, theirs] = await Promise.all([
    db.campaign.create({ data: { name: "AMZ import CPC", brandId: CPC, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } }),
    db.campaign.create({ data: { name: "AMZ import Ridhi", brandId: "ridhi", brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } }),
  ]);
  const onCpc = { id: user.id, brandId: CPC, viewBrand: CPC };

  // The column may be called "Amazon", "Amazon handle" or "Amazon storefront"; a sheet of only Amazon creators needs no handle or platform.
  for (const header of ["Amazon", "Amazon handle", "Amazon storefront", "amazon_handle"]) {
    const parsed = parseCreatorCsv(`name,${header}\nOne,amazon.com/shop/csv_alias_one\n`);
    assert.ok(parsed.ok && parsed.amazonRows[0]?.amazonHandle === "csv_alias_one" && parsed.rows.length === 0, header);
  }

  const csv = [
    "handle,platform,name,email,amazon handle,campaign,status",
    ",,Amazon Only,,https://www.amazon.com/shop/csv_amz_only?ref=abc,,",
    "@csv_amz_ig,instagram,Both Ways,,csv_amz_both,,contacted",
    ",,,,@CSV_AMZ_ONLY,,",
    ",,Junk,,not a handle!,,",
    "csv_amz_second_ig,instagram,,,csv_amz_only,AMZ import Ridhi,",
  ].join("\n");
  const report = await importCreators(csv, { userId: user.id, scope: allowed(onCpc), fallbackCampaignId: mine.id, fileName: "amazon.csv" });
  assert.ok(report.ok);
  assert.deepEqual([report.added, report.updated, report.skipped], [3, 0, 2], JSON.stringify(report.details));
  assert.equal(report.details.find((detail) => detail.row === 5)?.outcome, "skipped", "an invalid Amazon handle is skipped with a reason");

  const only = await db.influencer.findMany({ where: { amazonHandle: "csv_amz_only" }, include: { profiles: true, campaigns: true } });
  assert.equal(only.length, 1, "the same Amazon handle twice is one person");
  assert.equal(only[0].name, "Amazon Only");
  // The later row with a profile and the same Amazon handle added the profile to her, in the brand's campaign only.
  assert.deepEqual(only[0].profiles.map((profile) => profile.handle), ["csv_amz_second_ig"]);
  assert.deepEqual(only[0].campaigns.map((link) => link.campaignId), [mine.id]);
  assert.equal(await db.campaignCreator.count({ where: { campaignId: theirs.id } }), 0, "the other brand's campaign cannot be named");
  const both = await db.influencer.findFirstOrThrow({ where: { profiles: { some: { handle: "csv_amz_ig" } } } });
  assert.equal(both.amazonHandle, "csv_amz_both");

  // The same file again: nothing new.
  const again = await importCreators(csv, { userId: user.id, scope: allowed(onCpc), fallbackCampaignId: mine.id, fileName: "amazon.csv" });
  assert.ok(again.ok);
  assert.equal(again.added, 0);
  assert.equal(await db.influencer.count({ where: { amazonHandle: { in: ["csv_amz_only", "csv_amz_both"] } } }), 2);

  // The old column set still needs handle and platform.
  const old = parseCreatorCsv("name,email\nX,x@example.com\n");
  assert.equal(old.ok, false);
});

test("Creator Connections campaigns: Send message starts on Amazon whatever the status; elsewhere Instagram stays first; Amazon templates are picked there", async () => {
  const { destinationsFor, defaultDestination, pickTemplate } = await import("@/lib/channels");
  const { DEFAULT_TEMPLATES } = await import("@/lib/default-templates");
  const profiles = [{ id: "p1", platform: "instagram" as const, handle: "cc_maya" }];

  // In a Creator Connections campaign: Amazon first and default, even once contacted, even with Instagram.
  const inCc = destinationsFor({ profiles, email: "m@example.com", amazonHandle: "ccmaya", creatorConnections: true });
  assert.deepEqual(inCc.map((destination) => destination.channel), ["amazon", "dm", "email"]);
  assert.equal(inCc[0].label, "Amazon Creator Connections @ccmaya");
  for (const status of ["approved", "contacted", "interested", "content_expected"] as const) {
    assert.equal(defaultDestination(inCc, status, true)?.channel, "amazon", status);
  }
  // A creator with no Amazon details at all still gets the Amazon option inside such a campaign.
  assert.deepEqual(destinationsFor({ profiles, creatorConnections: true }).map((destination) => destination.label), ["Amazon Creator Connections", "Instagram DM @cc_maya"]);

  // Elsewhere: today's rule. Instagram stays default for a contacted creator, and a creator with no Amazon signal has no Amazon option.
  assert.deepEqual(destinationsFor({ profiles }).map((destination) => destination.channel), ["dm"]);
  const outside = destinationsFor({ profiles, amazonHandle: "ccmaya" });
  assert.deepEqual(outside.map((destination) => destination.channel), ["dm", "amazon"]);
  assert.equal(defaultDestination(outside, "contacted")?.channel, "dm");
  assert.equal(defaultDestination(outside, "approved")?.channel, "amazon", "not yet contacted: Amazon, where they applied");

  // The Amazon templates: no greeting, no teammate, picked only on the Amazon channel.
  const names = DEFAULT_TEMPLATES.map((template) => template.name);
  assert.ok(names.includes("Amazon: product selection link") && names.includes("Amazon: collab and affiliate"));
  const selection = DEFAULT_TEMPLATES.find((template) => template.name === "Amazon: product selection link")!;
  const plainSelection = DEFAULT_TEMPLATES.find((template) => template.name === "Product selection link")!;
  assert.equal(selection.purpose, plainSelection.purpose);
  assert.ok(selection.body.includes("{selection_link}"));
  const collab = DEFAULT_TEMPLATES.find((template) => template.name === "Amazon: collab and affiliate")!;
  assert.match(collab.body, /collaborate/);
  assert.match(collab.body, /email or your Instagram/);
  for (const template of [selection, collab]) assert.ok(!/^\s*(Hi|Hello|Hey|Dear)\b/i.test(template.body) && !template.body.includes("{sender}") && !template.body.includes("{name}"), template.name);
  const templates = DEFAULT_TEMPLATES.map((template, index) => ({ id: `t${index}`, ...template }));
  const idOf = (name: string) => templates.find((template) => template.name === name)!.id;
  assert.equal(pickTemplate(templates, "selection", "amazon")?.id, idOf("Amazon: product selection link"));
  assert.equal(pickTemplate(templates, "selection", "dm")?.id, idOf("Product selection link"));
  assert.equal(pickTemplate(templates, "other", "amazon")?.id, idOf("Amazon: collab and affiliate"));
  assert.equal(pickTemplate(templates, "other", "dm")?.id, idOf("Thank you"));
  assert.equal(pickTemplate(templates, "first", "amazon")?.id, idOf("Amazon: first message"));

  // Every page that builds a Message target passes the new signals.
  for (const file of ["src/app/(app)/campaigns/[id]/page.tsx", "src/app/(app)/influencers/[id]/page.tsx", "src/app/(app)/today/page.tsx", "src/actions/find-creators.ts", "src/lib/creator-card-data.ts", "src/components/task-list.tsx", "src/components/rachna/rachna-pick.tsx", "src/components/pipeline-board.tsx", "src/components/home-actions.tsx"]) {
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes("amazonHandle") && text.includes("creatorConnections"), file);
    assert.ok(!text.includes("amazonCreator: row.influencer.amazonTier !== null") && !text.includes("amazonCreator: influencer.amazonTier !== null"), `${file} uses isAmazonCreator`);
  }
  const window = readFileSync("src/components/message-button.tsx", "utf8");
  assert.ok(window.includes("defaultDestination(destinations, target.status, creatorConnections)"));
  assert.ok(!window.includes("AMAZON_CONSOLE_URL"), "no page saved: nothing is opened instead of a guess");
});

test("Creator Connections campaigns: the migration marks campaigns named so, the checkbox stays inside the brand, and the server tells the Message window", async () => {
  const { setCampaignCreatorConnections } = await import("@/lib/campaign-flags");
  const { allowed } = await import("@/lib/brand-scope");
  const { addMissingAmazonTemplates, AMAZON_DEFAULT_TEMPLATES } = await import("@/lib/amazon-templates");

  // The migration's own UPDATE, run again on campaigns made now: names with "Creator Connections" in any case only.
  const sql = readFileSync("prisma/migrations/20261207120000_amazon_creator_connections/migration.sql", "utf8");
  assert.ok(!/\b(DROP|DELETE|TRUNCATE)\b/i.test(sql), "additive only");
  const update = /UPDATE "Campaign"[^;]+;/.exec(sql)?.[0];
  assert.ok(update);
  const make = (name: string) => db.campaign.create({ data: { name, brandId: "cotton-print-club", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const [named, lower, plain] = await Promise.all([make("CPC Creator Connections Dec"), make("mig creator connections test"), make("CPC Christmas gifting")]);
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: named.id } })).creatorConnections, false, "off by default");
  await db.$executeRawUnsafe(update);
  const flags = await db.campaign.findMany({ where: { id: { in: [named.id, lower.id, plain.id] } }, select: { id: true, creatorConnections: true } });
  assert.deepEqual(Object.fromEntries(flags.map((row) => [row.id, row.creatorConnections])), { [named.id]: true, [lower.id]: true, [plain.id]: false });

  // The checkbox: inside the brand only.
  const user = await db.user.create({ data: { name: "flag person", email: "flag@amazon-cc.example", passwordHash: "x" } });
  const onRidhi = allowed({ id: user.id, brandId: "ridhi", viewBrand: "ridhi" });
  const onCpc = allowed({ id: user.id, brandId: "cotton-print-club", viewBrand: "cotton-print-club" });
  assert.deepEqual(await setCampaignCreatorConnections(plain.id, true, { userId: user.id, scope: onRidhi }), { ok: false, error: "This campaign no longer exists." });
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: plain.id } })).creatorConnections, false);
  assert.deepEqual(await setCampaignCreatorConnections(plain.id, true, { userId: user.id, scope: onCpc }), { ok: true, changed: true });
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: plain.id } })).creatorConnections, true);
  const action = readFileSync("src/actions/campaigns.ts", "utf8");
  const save = action.slice(action.indexOf("export async function saveCampaignCreatorConnections"));
  assert.ok(save.indexOf("requireUser()") > 0 && save.indexOf("scope: allowed(user)") > save.indexOf("requireUser()"), "signed in, inside the brand");
  assert.ok(action.includes('creatorConnections: formData.get("creatorConnections") === "on"'), "New campaign has the checkbox");

  // The Message window's server check returns the campaign flag and the Amazon handle with the creator.
  const messages = readFileSync("src/actions/messages.ts", "utf8");
  assert.ok(messages.includes("creatorConnections: campaign.creatorConnections") && messages.includes("amazonHandle: sendable.creator.influencer.amazonHandle"));

  // Deploy-day script logic: a dry run writes nothing, apply adds only the missing ones, never touching an existing one.
  const edited = await db.template.create({ data: { name: "Amazon: product selection link", purpose: "selection", body: "The team's own words {selection_link}" } });
  const dry = await addMissingAmazonTemplates(db, false);
  assert.deepEqual(dry.sort(), AMAZON_DEFAULT_TEMPLATES.map((t) => t.name).filter((name) => name !== "Amazon: product selection link").sort());
  assert.equal(await db.template.count({ where: { name: "Amazon: collab and affiliate" } }), 0, "dry run writes nothing");
  await addMissingAmazonTemplates(db, true);
  assert.equal(await db.template.count({ where: { name: "Amazon: collab and affiliate", campaignId: null } }), 1);
  assert.equal((await db.template.findUniqueOrThrow({ where: { id: edited.id } })).body, "The team's own words {selection_link}", "an existing template is never overwritten");
  assert.deepEqual(await addMissingAmazonTemplates(db, true), [], "a second run adds nothing");
  const script = readFileSync("scripts/add-amazon-templates.ts", "utf8");
  assert.ok(script.indexOf("DATABASE_URL") < script.indexOf('import("@prisma/client")') && script.includes("process.exit(1)"), "refuses to run without DATABASE_URL");
});

test("Home's Creator Connections tab, column and counts include creators added by Amazon handle and rows in Creator Connections campaigns (7 Dec 2026)", async () => {
  const { CREATOR_CONNECTIONS_ROW } = await import("@/lib/channels");
  const CPC = "cotton-print-club";
  const make = (name: string, creatorConnections: boolean) =>
    db.campaign.create({ data: { name, brandId: CPC, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [], creatorConnections } });
  const [ccCampaign, plainCampaign] = await Promise.all([make("Home CC campaign", true), make("Home plain campaign", false)]);
  const creator = (name: string, data: { amazonHandle?: string; amazonTier?: string } = {}) => db.influencer.create({ data: { name, ...data } });
  const [byHandle, byTier, plainInCc, plainElsewhere] = await Promise.all([
    creator("Home handle only", { amazonHandle: "home_handle_only" }),
    creator("Home tier only", { amazonTier: "Gold" }),
    creator("Home plain in CC"),
    creator("Home plain elsewhere"),
  ]);
  const link = (campaignId: string, influencerId: string) => db.campaignCreator.create({ data: { campaignId, influencerId } });
  const rows = await Promise.all([link(plainCampaign.id, byHandle.id), link(plainCampaign.id, byTier.id), link(ccCampaign.id, plainInCc.id), link(plainCampaign.id, plainElsewhere.id)]);
  const ids = rows.map((row) => row.id);
  // The rule sits inside AND next to another OR, the way Home combines it with its own checks.
  const found = await db.campaignCreator.findMany({
    where: { id: { in: ids }, OR: [{ status: { not: "completed" } }], AND: [CREATOR_CONNECTIONS_ROW], influencer: { archived: false } },
    select: { influencerId: true },
  });
  assert.deepEqual(new Set(found.map((row) => row.influencerId)), new Set([byHandle.id, byTier.id, plainInCc.id]), "handle, tier and Creator Connections campaign count; a plain creator in a plain campaign does not");

  // Home uses the shared rule everywhere, not the old tier-only check.
  const home = readFileSync("src/app/(app)/today/page.tsx", "utf8");
  assert.ok(!home.includes("amazonTier: { not: null }"), "no tier-only rule left on Home");
  assert.ok(home.includes("AND: [CREATOR_CONNECTIONS_ROW]"));
  assert.ok(/narrowed = \{ \.\.\.\(amazonOnly \? ccRow/.test(home), "the ?source=amazon list uses the rule");
  assert.ok(home.includes("where: { ...dueAny, ...ccRow }"), "the Creator Connections due count uses the rule");
});

test("CSV import: an Amazon-only row is kept when the sheet fills the platform column but the handle is blank (7 Dec 2026)", async () => {
  const { parseCreatorCsv } = await import("@/lib/csv");
  const parsed = parseCreatorCsv(
    [
      "handle,platform,name,amazon_handle",
      ",Instagram,Priya,@priyafinds",
      "bad handle!,Instagram,Bad Social,@goodamazon",
      "someone,Myspace,Wrong Platform,amazon.com/shop/wrongplatformamz",
      ",Instagram,Nothing,",
      "@real_ig,Instagram,Real,",
    ].join("\n"),
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.amazonRows.map((row) => row.amazonHandle), ["priyafinds", "goodamazon", "wrongplatformamz"]);
  assert.match(parsed.amazonRows[0].warnings.join(" "), /Platform "Instagram" was given without a handle/);
  assert.match(parsed.amazonRows[1].warnings.join(" "), /not a valid instagram handle\. Added by Amazon handle only\./);
  assert.match(parsed.amazonRows[2].warnings.join(" "), /Unknown platform "Myspace"\. Added by Amazon handle only\./);
  assert.deepEqual(parsed.rows.map((row) => row.handle), ["real_ig"]);
  assert.deepEqual(parsed.errors.map((error) => [error.row, error.reason]), [[5, "Handle is empty."]], "a platform alone with no Amazon handle is still refused");
});

test("Edit details still works when two creators already share an Amazon handle, while a new clash is refused (7 Dec 2026)", async () => {
  const { checkAmazonHandleEdit } = await import("@/lib/add-creator");
  const { allowed } = await import("@/lib/brand-scope");
  const user = await db.user.create({ data: { name: "twin editor", email: "twin-editor@amazon-edit.example", passwordHash: "x" } });
  const scope = allowed({ id: user.id, brandId: null, viewBrand: null });
  // Two near-simultaneous adds left two creators with the same handle.
  const [first, second, other] = await Promise.all([
    db.influencer.create({ data: { name: "Twin One", amazonHandle: "twin_handle" } }),
    db.influencer.create({ data: { name: "Twin Two", amazonHandle: "twin_handle" } }),
    db.influencer.create({ data: { name: "Someone Else", amazonHandle: "other_handle" } }),
  ]);
  // The edit form posts the unchanged handle (in any spelling): accepted on both.
  assert.deepEqual(await checkAmazonHandleEdit(first.id, "twin_handle", scope), { ok: true, handle: "twin_handle" });
  assert.deepEqual(await checkAmazonHandleEdit(second.id, "@Twin_Handle", scope), { ok: true, handle: "twin_handle" });
  // Changing to a handle someone else has is still refused.
  assert.deepEqual(await checkAmazonHandleEdit(first.id, "other_handle", scope), { ok: false, error: "Amazon @other_handle already belongs to Someone Else." });
  const clash = await checkAmazonHandleEdit(other.id, "twin_handle", scope);
  assert.ok(!clash.ok && /^Amazon @twin_handle already belongs to Twin (One|Two)\.$/.test(clash.error));
});

test("Facebook Login on the live site needs APP_URL, so the return address never comes from the request's Host header", async () => {
  const { missingMetaLoginSettings } = await import("@/lib/meta-connection");
  const env = process.env as Record<string, string | undefined>;
  const saved = { NODE_ENV: env.NODE_ENV, APP_URL: env.APP_URL, META_APP_ID: env.META_APP_ID, META_APP_SECRET: env.META_APP_SECRET, META_LOGIN_CONFIG_ID: env.META_LOGIN_CONFIG_ID };
  try {
    Object.assign(env, { META_APP_ID: "1", META_APP_SECRET: "fake", META_LOGIN_CONFIG_ID: "2", APP_URL: "" });
    env.NODE_ENV = "production";
    assert.deepEqual(missingMetaLoginSettings(), ["APP_URL"]);
    env.APP_URL = "https://example.test";
    assert.deepEqual(missingMetaLoginSettings(), []);
    env.NODE_ENV = "test";
    env.APP_URL = "";
    assert.deepEqual(missingMetaLoginSettings(), [], "local runs may use the request's address");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
});

test("The bin on the Creators and Campaigns rows: asks first with what is linked, moves to the Bin (never deletes), restores, logs it, and stays inside the brand (9 Dec 2026)", async () => {
  const { previewCreatorBin, setCreatorBinned, previewCampaignBin } = await import("@/lib/bin");
  const { setCampaignArchived } = await import("@/lib/campaign-removal");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign } = await makeUserAndCampaign("bin-campaign", ["runner"]);
  const admin = { userId: user.id, role: "admin", scope: allowed({ id: user.id, brandId: "test", viewBrand: null }) };
  const marketer = { ...admin, role: "marketer" };

  const creator = await makeCreator(campaign.id, "bin_maya", { status: "product_shipped" });
  const product = await db.product.create({ data: { brandId: "test", sku: "BIN-1", title: "Runner", stock: 3 } });
  const address = { shipName: "x", address1: "x", city: "x", state: "x", postalCode: "x", country: "United States" };
  const [openGift, doneGift] = await Promise.all([
    db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status: "shipped", ...address } }),
    db.giftOrder.create({ data: { campaignCreatorId: creator.id, productId: product.id, status: "delivered", ...address } }),
  ]);
  await db.message.create({ data: { campaignCreatorId: creator.id, userId: user.id, channel: "dm", direction: "outbound", body: "Hi" } });

  // The question asked first counts what is linked, and says an open gift is not cancelled.
  assert.deepEqual(await previewCreatorBin(creator.influencerId, marketer), { ok: true, name: "Person bin_maya", binned: false, openGifts: 1, lines: ["In 1 campaign", "2 gift orders (1 still open)", "1 message", "0 posts, 0 uploaded files"] });
  assert.deepEqual(await previewCampaignBin(campaign.id, admin), { ok: true, name: "bin-campaign", binned: false, openGifts: 1, lines: ["1 creator", "2 gift orders (1 still open)", "1 message"] });
  assert.equal((await previewCampaignBin(campaign.id, marketer)).ok, true, "anyone on the team can bin a campaign (11 Dec 2026)");

  // Binning a creator hides them (archived) and keeps every gift, message and campaign link; it is logged.
  const before = await db.activity.count({ where: { influencerId: creator.influencerId } });
  assert.deepEqual(await setCreatorBinned(creator.influencerId, true, marketer), { ok: true, message: "Person bin_maya moved to the Bin." });
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: creator.influencerId } })).archived, true);
  assert.equal(await db.giftOrder.count({ where: { id: { in: [openGift.id, doneGift.id] } } }), 2, "gift orders are never deleted");
  assert.equal((await db.giftOrder.findUniqueOrThrow({ where: { id: openGift.id } })).status, "shipped", "an open gift is not cancelled");
  assert.equal(await db.message.count({ where: { campaignCreatorId: creator.id } }), 1);
  assert.equal((await readCreator(creator.id)).status, "product_shipped", "the creator's stage in the campaign is kept");
  const logged = await db.activity.findFirstOrThrow({ where: { influencerId: creator.influencerId, kind: "influencer_archived" }, orderBy: { createdAt: "desc" } });
  assert.equal(logged.body, "Moved to the Bin. Campaigns, gifts, messages and history are kept.");
  assert.equal(logged.userId, user.id);
  assert.deepEqual(await setCreatorBinned(creator.influencerId, true, marketer), { ok: true, message: "Person bin_maya is already in the Bin." });
  assert.equal(await db.activity.count({ where: { influencerId: creator.influencerId } }), before + 1, "a second press logs nothing");
  const inBin = await previewCreatorBin(creator.influencerId, marketer);
  assert.ok(inBin.ok && inBin.binned, "the Bin view offers Restore");
  assert.deepEqual(await setCreatorBinned(creator.influencerId, false, marketer), { ok: true, message: "Person bin_maya is back on the Creators list." });
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: creator.influencerId } })).archived, false);
  assert.equal((await db.activity.findFirstOrThrow({ where: { influencerId: creator.influencerId }, orderBy: { createdAt: "desc" } })).kind, "influencer_unarchived");

  // Binning a campaign is the archive: status archived, everything kept, restored as Paused.
  assert.equal((await setCampaignArchived(campaign.id, true, admin)).ok, true);
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status, "archived");
  assert.equal(await db.campaignCreator.count({ where: { campaignId: campaign.id } }), 1);
  assert.equal(await db.giftOrder.count({ where: { campaignCreator: { campaignId: campaign.id } } }), 2);
  const campaignInBin = await previewCampaignBin(campaign.id, admin);
  assert.ok(campaignInBin.ok && campaignInBin.binned);
  assert.equal((await setCampaignArchived(campaign.id, false, admin)).ok, true);
  assert.equal((await db.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status, "paused");

  // Another brand's creator and campaign do not exist for this person, and nothing about them changes.
  const elsewhere = await db.campaign.create({ data: { name: "bin-elsewhere", brandId: "elsewhere", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const theirs = await makeCreator(elsewhere.id, "bin_other");
  assert.deepEqual(await previewCreatorBin(theirs.influencerId, marketer), { ok: false, error: "That creator is not one you can change." });
  assert.deepEqual(await setCreatorBinned(theirs.influencerId, true, admin), { ok: false, error: "That creator is not one you can change." });
  assert.deepEqual(await previewCampaignBin(elsewhere.id, admin), { ok: false, error: "That campaign is not one you can change." });
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: theirs.influencerId } })).archived, false);

  // A creator who also works with another brand: anyone on the team may bin them now (11 Dec 2026, Khushi).
  await db.campaignCreator.create({ data: { campaignId: elsewhere.id, influencerId: creator.influencerId } });
  assert.equal((await previewCreatorBin(creator.influencerId, marketer)).ok, true);
  assert.equal((await setCreatorBinned(creator.influencerId, true, marketer)).ok, true, "a one-brand person can bin a shared creator");
  assert.equal((await setCreatorBinned(creator.influencerId, false, marketer)).ok, true, "and restore them");
  const everyBrand = { ...admin, scope: allowed({ id: user.id, brandId: null, viewBrand: null }) };
  assert.equal((await setCreatorBinned(creator.influencerId, true, everyBrand)).ok, true);
  assert.equal((await setCreatorBinned(creator.influencerId, false, everyBrand)).ok, true);

  // The rows carry the bin, the server action checks the person, and the old archive button uses the same rule.
  const actions = readFileSync("src/actions/bin.ts", "utf8");
  assert.ok(actions.includes("await requireUser()") && actions.includes("scope: allowed(user)"), "every bin action is signed in and limited to the account's brand");
  assert.ok(readFileSync("src/actions/influencers.ts", "utf8").includes("await setCreatorBinned("), "the creator page's Archive uses the same rule");
  for (const page of ["src/app/(app)/influencers/page.tsx", "src/app/(app)/campaigns/page.tsx"]) {
    assert.ok(readFileSync(page, "utf8").includes("<BinButton kind="), `${page} has a bin in each row`);
  }
  const button = readFileSync("src/components/bin-button.tsx", "utf8");
  assert.ok(button.includes("<Dialog open={open}") && button.includes("Nothing is deleted."), "the bin asks first and says nothing is deleted");
  assert.ok(!/\.delete(Many)?\(/.test(readFileSync("src/lib/bin.ts", "utf8")), "the bin never deletes a row");
});

test("The Status column on the Creators list: the team's own note shows instead of the journey status, never changes it, stays inside the brand and is logged (9 Dec 2026)", async () => {
  const { saveStatusNote, cleanStatusNote, STATUS_NOTE_MAX } = await import("@/lib/status-note");
  const { loadCreatorsList, creatorsParams } = await import("@/lib/creators-list");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign } = await makeUserAndCampaign("status-note", ["runner"]);
  const scope = allowed({ id: user.id, brandId: "test", viewBrand: null });
  const who = { userId: user.id, userName: "Yahika", scope };

  // Typed notes are made tidy: one line, trimmed, at most 80 characters; anything that is not text is empty.
  assert.equal(cleanStatusNote("  Interested,\n  paid  "), "Interested, paid");
  assert.equal(cleanStatusNote("x".repeat(200)).length, STATUS_NOTE_MAX);
  assert.equal(cleanStatusNote(12345), "");
  assert.equal(cleanStatusNote({ note: "x" }), "");

  const creator = await makeCreator(campaign.id, "note_maya", { status: "replied" });
  // The list knows each row's campaign link and its journey status.
  const list = await loadCreatorsList(scope, creatorsParams({ q: "note_maya" }));
  assert.equal(list.statuses.get(creator.influencerId)?.id, creator.id);
  assert.equal(list.statuses.get(creator.influencerId)?.status, "replied");
  assert.equal(list.statuses.get(creator.influencerId)?.statusNote, null, "no note: the automatic status shows");

  // Saving a note keeps the real status, records who and when, and logs it.
  assert.deepEqual(await saveStatusNote(creator.id, "  Interested, paid ", who), { ok: true, note: "Interested, paid" });
  let saved = await db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id } });
  assert.equal(saved.statusNote, "Interested, paid");
  assert.equal(saved.statusNoteBy, "Yahika");
  assert.ok(saved.statusNoteAt);
  assert.equal(saved.status, "replied", "a note never changes the creator's status");
  const logged = await db.activity.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, orderBy: { createdAt: "desc" } });
  assert.deepEqual([logged.kind, logged.body, logged.userId], ["note", 'Status note set to "Interested, paid".', user.id]);

  // The journey moves on: the note stays as written.
  await db.campaignCreator.update({ where: { id: creator.id }, data: { status: "product_shipped" } });
  assert.equal((await loadCreatorsList(scope, creatorsParams({ q: "note_maya" }))).statuses.get(creator.influencerId)?.statusNote, "Interested, paid");

  // The same note again writes and logs nothing.
  const count = await db.activity.count({ where: { campaignCreatorId: creator.id } });
  assert.equal((await saveStatusNote(creator.id, "Interested, paid", who)).ok, true);
  assert.equal(await db.activity.count({ where: { campaignCreatorId: creator.id } }), count);

  // Clearing it brings back the automatic status.
  assert.deepEqual(await saveStatusNote(creator.id, "   ", who), { ok: true, note: null });
  saved = await db.campaignCreator.findUniqueOrThrow({ where: { id: creator.id } });
  assert.deepEqual([saved.statusNote, saved.statusNoteAt, saved.statusNoteBy, saved.status], [null, null, null, "product_shipped"]);
  assert.equal((await db.activity.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, orderBy: { createdAt: "desc" } })).body, "Status note cleared; the automatic status (Product shipped) shows again.");

  // Another brand's link does not exist for this person, and nothing about it changes.
  const elsewhere = await db.campaign.create({ data: { name: "status-note-elsewhere", brandId: "elsewhere", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const theirs = await db.campaignCreator.create({ data: { campaignId: elsewhere.id, influencerId: creator.influencerId, status: "agreed" } });
  assert.deepEqual(await saveStatusNote(theirs.id, "forged", who), { ok: false, error: "That creator is not one you can change." });
  assert.equal((await db.campaignCreator.findUniqueOrThrow({ where: { id: theirs.id } })).statusNote, null);
  // The row never shows the other brand's link, even when it is the most recent.
  await db.campaignCreator.update({ where: { id: theirs.id }, data: { statusNote: "their note" } });
  assert.equal((await loadCreatorsList(scope, creatorsParams({ q: "note_maya" }))).statuses.get(creator.influencerId)?.id, creator.id);

  // The action checks the person and the account's brand; the page has the column; the cell keeps the journey status in view.
  const action = readFileSync("src/actions/campaign-creators.ts", "utf8");
  assert.match(action, /export async function saveStatusNoteAction[\s\S]*?await requireUser\(\)[\s\S]*?scope: allowed\(user\)/, "the action is signed in and limited to the account's brand");
  const lib = readFileSync("src/lib/status-note.ts", "utf8");
  assert.ok(!/\bstatus:\s*(?!true)/.test(lib.slice(lib.indexOf("tx.campaignCreator.update"), lib.indexOf("logActivity(tx"))), "saving a note writes only the note's own columns");
  const page = readFileSync("src/app/(app)/influencers/page.tsx", "utf8");
  assert.ok(page.includes("<TableHead>Status</TableHead>") && page.includes("<StatusNoteCell"), "the Creators list has a Status column");
  const cell = readFileSync("src/components/status-note-cell.tsx", "utf8");
  assert.ok(cell.includes("Journey: {auto}") && cell.includes("edited") && cell.includes("<CreatorStatusPill"), "a note is marked edited and the journey status stays visible");
  const migrations = readdirSync("prisma/migrations").filter((name) => name.endsWith("_status_note"));
  assert.equal(migrations.length, 1);
  assert.doesNotMatch(readFileSync(`prisma/migrations/${migrations[0]}/migration.sql`, "utf8"), /DROP|UPDATE|NOT NULL/i, "the migration only adds empty columns");
});

test("The Status column sticks to the campaign link the team wrote a note on, even when another campaign is newer (9 Dec 2026)", async () => {
  const { saveStatusNote } = await import("@/lib/status-note");
  const { loadCreatorsList, creatorsParams } = await import("@/lib/creators-list");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign } = await makeUserAndCampaign("status-note-stick", ["runner"]);
  const scope = allowed({ id: user.id, brandId: "test", viewBrand: null });
  const creator = await makeCreator(campaign.id, "note_priya", { status: "replied" });
  assert.equal((await saveStatusNote(creator.id, "Interested, paid", { userId: user.id, userName: "Yahika", scope })).ok, true);

  // She joins a second campaign of the same brand, and that link moves on after the note was written.
  const other = await db.campaign.create({ data: { name: "status-note-stick-b", brandId: "test", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const later = await db.campaignCreator.create({ data: { campaignId: other.id, influencerId: creator.influencerId, status: "contacted" } });
  await db.campaignCreator.update({ where: { id: later.id }, data: { status: "product_shipped" } });
  let shown = (await loadCreatorsList(scope, creatorsParams({ q: "note_priya" }))).statuses.get(creator.influencerId);
  assert.equal(shown?.id, creator.id, "the noted link stays in the list");
  assert.equal(shown?.statusNote, "Interested, paid");

  // Clearing the note lets the most recently active campaign show again.
  await saveStatusNote(creator.id, "", { userId: user.id, userName: "Yahika", scope });
  await db.campaignCreator.update({ where: { id: later.id }, data: { status: "content_expected" } });
  shown = (await loadCreatorsList(scope, creatorsParams({ q: "note_priya" }))).statuses.get(creator.influencerId);
  assert.equal(shown?.id, later.id);

  const lib = readFileSync("src/lib/creators-list.ts", "utf8");
  assert.ok(lib.includes('orderBy: [{ statusNoteAt: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }, { id: "asc" }]'), "links with a note come first");
});

test("Start fresh: a brand's old reminders leave Home and the bell, new ones still show, other brands and every status stay as they were (9 Dec 2026)", async () => {
  const { runAutomations } = await import("@/lib/automation");
  const { allowed } = await import("@/lib/brand-scope");
  const { DUE_STATUSES, dueWhere, freshWhere } = await import("@/lib/due");
  const A = "fresh-a";
  const B = "fresh-b";
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const cutoff = ago(2);
  const user = await db.user.create({ data: { name: "fresh", email: "fresh@example.com", passwordHash: "x" } });
  const campaign = (brandId: string) => db.campaign.create({ data: { name: `fresh ${brandId}`, brandId, brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } });
  const [campaignA, campaignB] = await Promise.all([campaign(A), campaign(B)]);
  const oldReply = { status: "replied", nextAction: "Answer the creator", nextActionDueAt: ago(30), waitingOn: "team" } as const;

  // Brand A: an old reply, an old reply that got a new message after the cutoff, and a follow-up that falls due after it.
  const oldA = await makeCreator(campaignA.id, "fresh_old_a", oldReply);
  const newReplyA = await makeCreator(campaignA.id, "fresh_new_reply_a", oldReply);
  const followUpA = await makeCreator(campaignA.id, "fresh_follow_up_a", { status: "contacted", lastContactedAt: ago(5) });
  await db.message.createMany({
    data: [
      { campaignCreatorId: oldA.id, userId: user.id, channel: "dm", direction: "inbound", body: "old", sentAt: ago(30) },
      { campaignCreatorId: newReplyA.id, userId: user.id, channel: "dm", direction: "inbound", body: "new", sentAt: ago(1) },
    ],
  });
  // Brand B (like MWC) has no cutoff: its old reply stays.
  const oldB = await makeCreator(campaignB.id, "fresh_old_b", oldReply);
  const fresh = { [A]: cutoff };

  // The daily run must not bring the old item back, and must not change it.
  await runAutomations("manual", now);
  const after = await db.campaignCreator.findMany({ where: { id: { in: [oldA.id, newReplyA.id, oldB.id] } }, select: { status: true, nextActionDueAt: true } });
  for (const row of after) assert.deepEqual([row.status, row.nextActionDueAt?.getTime()], ["replied", ago(30).getTime()], "the old due time and the status are kept");
  assert.equal((await readCreator(followUpA.id)).status, "follow_up_due");

  const dueIds = async (brandId: string | null, cutoffs: Record<string, Date>, extra: Record<string, unknown> = {}) =>
    (await db.campaignCreator.findMany({ where: { ...dueWhere(allowed({ id: user.id, brandId, viewBrand: null }), DUE_STATUSES, now, cutoffs), ...extra }, select: { id: true } }))
      .map((row) => row.id)
      .filter((id) => [oldA.id, newReplyA.id, followUpA.id, oldB.id].includes(id))
      .sort();
  const sorted = (...ids: string[]) => [...ids].sort();

  // Without a cutoff everything due shows, as before.
  assert.deepEqual(await dueIds(null, {}), sorted(oldA.id, newReplyA.id, followUpA.id, oldB.id));
  // Brand A's view: the old reply is gone, the new reply and the new follow-up show.
  assert.deepEqual(await dueIds(A, fresh), sorted(newReplyA.id, followUpA.id));
  // Brand B's view and the all-brands view: B is untouched, A uses its own cutoff.
  assert.deepEqual(await dueIds(B, fresh), [oldB.id]);
  assert.deepEqual(await dueIds(null, fresh), sorted(newReplyA.id, followUpA.id, oldB.id));
  // A page's own AND (Creator Connections on Home) adds to the rule instead of replacing it.
  assert.deepEqual(await dueIds(null, fresh, { AND: [{ influencer: { archived: false } }] }), sorted(newReplyA.id, followUpA.id, oldB.id));
  // Another brand's cutoff never narrows a view it is not in; no cutoff in view means no extra rule at all.
  assert.deepEqual(await dueIds(B, { [A]: now }), [oldB.id]);
  assert.equal(freshWhere(allowed({ id: user.id, brandId: B, viewBrand: null }), fresh), null);
  assert.equal(freshWhere(allowed({ id: user.id, brandId: null, viewBrand: null }), {}), null);
  // Statuses were never touched by any of this.
  assert.equal((await readCreator(oldA.id)).status, "replied");

  // The bell (shell) and Home both pass each brand's cutoff; the script touches only Ridhi and CPC, and only remindersFrom.
  for (const file of ["src/app/(app)/layout.tsx", "src/app/(app)/today/page.tsx"]) {
    const source = readFileSync(file, "utf8");
    assert.ok(source.includes("remindersFromIn(view)") && !/dueWhere\([^)]*now\)/.test(source), `${file} applies the start-fresh time`);
  }
  const script = readFileSync("scripts/start-fresh-reminders.ts", "utf8");
  assert.ok(script.includes('START_FRESH_BRANDS = ["ridhi", "cotton-print-club"]') && !script.includes('"mwc"'), "MWC keeps every reminder");
  assert.ok(!/campaignCreator\.(update|delete|create)|\$executeRaw/.test(script), "the script never changes a creator");
  const migrations = readdirSync("prisma/migrations").filter((name) => name.endsWith("_reminders_from"));
  assert.equal(migrations.length, 1);
  assert.doesNotMatch(readFileSync(`prisma/migrations/${migrations[0]}/migration.sql`, "utf8"), /DROP|UPDATE|NOT NULL/i, "the migration only adds an empty column");
});

test("Ridhi's Creator ranking has no Amazon filters; CPC, MWC and the all-brands view keep them", async () => {
  const { amazonFiltersShown, clearedParams, filterPanel, rankingParams, rankingQuery, withoutAmazonFilters } = await import("@/lib/ranking");
  assert.equal(amazonFiltersShown({ brandId: "ridhi" }), false);
  assert.equal(amazonFiltersShown({ brandId: "cotton-print-club" }), true);
  assert.equal(amazonFiltersShown({ brandId: "mwc" }), true);
  assert.equal(amazonFiltersShown({ brandId: null }), true, "an admin looking at all brands keeps them");

  // Amazon choices in the address are dropped; the other filters stay.
  const asked = rankingParams({ tier: "gold,none", gmv: "yes", links: "sold", posted: "yes", q: "anya" });
  const cleaned = withoutAmazonFilters(asked);
  assert.deepEqual(cleaned, { ...asked, tier: [], gmv: "any", links: "any" });
  const query = rankingQuery(cleaned);
  assert.equal(query.tier ?? query.gmv ?? query.links, undefined);
  assert.equal(query.posted, "yes");

  const context = { owners: [], campaigns: [], tiers: ["gold"], platforms: [], linksAvailable: true };
  const titles = (amazon?: boolean) => filterPanel(clearedParams(asked), context, amazon === undefined ? {} : { amazon }).map((group) => group.title);
  assert.ok(titles().includes("Amazon and sales"), "the default keeps the Amazon group (Creators list, CPC, MWC)");
  assert.ok(!titles(false).includes("Amazon and sales"));
  assert.equal(titles(false).length, titles().length - 1, "only the Amazon group goes");

  // The page and its CSV both apply the rule from the view.
  for (const file of ["src/app/(app)/influencers/ranking/page.tsx", "src/app/(app)/influencers/ranking/export/route.ts"]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /amazonFiltersShown\(view\)/, `${file} decides from the view`);
    assert.match(source, /withoutAmazonFilters\(asked\)/, `${file} ignores Amazon choices in the address`);
  }
  assert.match(readFileSync("src/app/(app)/influencers/ranking/page.tsx", "utf8"), /\{ amazon \}\)/, "the panel leaves the Amazon group out");
});

test("Ridhi's Creator ranking has no Amazon sorts or Amazon columns either (9 Dec 2026)", async () => {
  const { sortGroupsFor, withoutAmazonFilters, rankingParams, SORT_GROUPS } = await import("@/lib/ranking");
  assert.deepEqual(sortGroupsFor(true), SORT_GROUPS);
  const ridhi = sortGroupsFor(false).flatMap((group) => group.keys);
  for (const key of ["links", "perDollar", "gmv", "tier"]) assert.ok(!ridhi.includes(key as never), `${key} is not in Ridhi's Sort menu`);
  assert.ok(ridhi.includes("giftValue"), "gift value stays");
  assert.equal(withoutAmazonFilters(rankingParams({ sort: "tier" })).sort, rankingParams({}).sort);
  assert.equal(withoutAmazonFilters(rankingParams({ sort: "followers" })).sort, "followers");
  const page = readFileSync("src/app/(app)/influencers/ranking/page.tsx", "utf8");
  assert.ok(page.includes("sortGroupsFor(amazon)") && page.includes("{amazon ? (") && page.includes("amazon && row.tier"));
});

test("Creators list: the Campaign drop-down shows one campaign's creators, only the brand's own campaigns (9 Dec 2026)", async () => {
  const { campaignChoiceGroups } = await import("@/lib/creators-list");
  const groups = campaignChoiceGroups([
    { id: "c1", name: "Christmas", brandId: "ridhi", status: "active" },
    { id: "c2", name: "Diwali", brandId: "ridhi", status: "completed" },
    { id: "c3", name: "Old test", brandId: "ridhi", status: "archived" },
    { id: "c4", name: "Draft one", brandId: "ridhi", status: "draft" },
  ]);
  assert.deepEqual(groups.map((group) => group.label), ["Running", "Finished", "In the Bin"]);
  assert.deepEqual(groups[0].options.map((option) => option.label), ["Christmas", "Draft one"]);
  const all = campaignChoiceGroups([{ id: "c1", name: "Christmas", brandId: "ridhi", status: "active" }], (brandId) => `${brandId} · `);
  assert.equal(all[0].options[0].label, "ridhi · Christmas");
  assert.deepEqual(campaignChoiceGroups([]), []);

  const page = readFileSync("src/app/(app)/influencers/page.tsx", "utf8");
  assert.ok(page.includes('id="creators-campaign"') && page.includes('name="campaign"') && page.includes('hidden(["campaign"])'), "the drop-down sends the same campaign filter and keeps the other choices");
  assert.ok(page.includes("All campaigns"));
  const list = readFileSync("src/lib/creators-list.ts", "utf8");
  // The choices come from the brand scope, and the filter itself is checked inside it (a forged id finds nothing).
  assert.ok(list.includes("db.campaign.findMany({ where: view.campaigns, select: { id: true, name: true, brandId: true, status: true }"));
  assert.ok(list.includes("if (f.campaign) link.push({ campaignId: f.campaign });") && list.includes("campaigns: { some: { AND: [view.creators, link] } }"));
  // With one campaign chosen, the Status column shows that campaign's status.
  assert.ok(list.includes("statusLinksFor(pageIds, view, params.filters.campaign)") && list.includes("campaignId ? { campaignId } : {}"));
});

test("Pasted Instagram link: followers come from Business Discovery whatever CREATOR_SOURCE says, and any failure falls back without blocking", async () => {
  const { enrichProfile, profileFields } = await import("@/lib/add-creator");
  const { enrichInstagramProfile, ENRICH_NOTES } = await import("@/lib/fetching/adapters/meta-free");
  const before = process.env.CREATOR_SOURCE;
  process.env.CREATOR_SOURCE = "manual";
  try {
    const found = await enrichProfile("instagram", "bd_maya");
    assert.deepEqual([found.followers, found.name, found.bio, found.source, found.engagementRate], [5000, "Name of bd_maya", "Home and textiles.", "meta_free", 2.2]);
    assert.ok(found.fetchedAt && found.lastPostUrl === "https://www.instagram.com/p/x/" && found.fetchNote === null);
    assert.equal(profileFields(found).source, "meta_free", "a fetched row is credited to Meta");

    // A personal account: Business Discovery has nothing, so the profile is bare, "manual", with a plain note.
    const personal = await enrichProfile("instagram", "personal_ria");
    assert.deepEqual([personal.followers, personal.fetchedAt, personal.fetchNote, profileFields(personal).source], [null, null, ENRICH_NOTES.not_professional, "manual"]);
    const limited = await enrichProfile("instagram", "limited_ria");
    assert.deepEqual([limited.followers, limited.fetchNote], [null, ENRICH_NOTES.rate_limited]);

    // A Meta that answers too late: given up at the deadline, never waiting for Meta.
    const started = Date.now();
    const slow = await enrichInstagramProfile("slow_ria", 300);
    assert.equal(slow.outcome, "timeout");
    assert.ok(Date.now() - started < 800, "the deadline is kept");
    assert.equal(slow.profile.fetchNote, ENRICH_NOTES.timeout);
    // The add path's own deadline stays well inside Netlify's 10 seconds.
    const meta = readFileSync("src/lib/fetching/adapters/meta-free.ts", "utf8");
    assert.ok(meta.includes("export const ENRICH_BUDGET_MS = 6_000;") && meta.includes("makeCaller(token, Date.now() + budgetMs)"));

    // No Meta key: no call at all, and the note says so.
    const token = process.env.META_ACCESS_TOKEN;
    delete process.env.META_ACCESS_TOKEN;
    const calls = graphCalls.length;
    try {
      const bare = await enrichProfile("instagram", "bd_nokey");
      assert.deepEqual([bare.followers, bare.fetchNote, graphCalls.length], [null, ENRICH_NOTES.not_configured, calls]);
    } finally {
      process.env.META_ACCESS_TOKEN = token;
    }
    // TikTok and YouTube links still go to the configured source, unchanged.
    const tiktok = await enrichProfile("tiktok", "bd_tok");
    assert.deepEqual([tiktok.followers, tiktok.source, tiktok.fetchNote], [null, "manual", null]);

    // CREATOR_SOURCE=meta_free: a failed look is not repeated through the adapter (one Meta call, one 6 s budget).
    process.env.CREATOR_SOURCE = "meta_free";
    const callsBefore = graphCalls.length;
    const once = await enrichProfile("instagram", "personal_ria");
    assert.deepEqual([once.followers, once.fetchNote], [null, ENRICH_NOTES.not_professional]);
    const personalCalls = graphCalls.length - callsBefore;
    process.env.CREATOR_SOURCE = "manual";
    const callsManual = graphCalls.length;
    await enrichProfile("instagram", "personal_ria");
    assert.equal(personalCalls, graphCalls.length - callsManual, "meta_free asks Meta no more often than manual");
  } finally {
    if (before === undefined) delete process.env.CREATOR_SOURCE;
    else process.env.CREATOR_SOURCE = before;
  }
});

test("Add creator from a link: followers saved, typed followers only when nothing was fetched, missing figures filled without overwriting", async () => {
  const { addCreator, parseTypedFollowers, TYPED_FOLLOWERS_NOTE } = await import("@/lib/add-creator");
  const { ENRICH_NOTES } = await import("@/lib/fetching/adapters/meta-free");
  const { allowed } = await import("@/lib/brand-scope");
  const user = await db.user.create({ data: { name: "link add", email: "link-add@example.com", passwordHash: "x" } });
  const campaign = await db.campaign.create({ data: { name: "Link add CPC", brandId: "cotton-print-club", brief: "Gift linens.", nicheKeywords: [], negativeKeywords: [] } });
  const who = { userId: user.id, scope: allowed({ id: user.id, brandId: "cotton-print-club", viewBrand: "cotton-print-club" }) };
  const base = { amazonHandle: "", name: null, email: null, location: null, campaignId: campaign.id };
  const profileOf = (handle: string) => db.socialProfile.findUniqueOrThrow({ where: { platform_handle: { platform: "instagram", handle } } });

  assert.deepEqual(parseTypedFollowers("12,400"), { ok: true, value: 12_400 });
  assert.deepEqual(parseTypedFollowers(" 12.4K "), { ok: true, value: 12_400 });
  assert.deepEqual(parseTypedFollowers("1.2m"), { ok: true, value: 1_200_000 });
  assert.deepEqual(parseTypedFollowers(""), { ok: true, value: null });
  for (const junk of ["lots", "-5", "12k followers", "99999999999"]) assert.equal(parseTypedFollowers(junk).ok, false, junk);
  assert.equal((await addCreator({ ...base, url: "https://www.instagram.com/link_junk/", followers: "lots" }, who)).ok, false, "a bad figure is refused before anything is written");
  assert.equal(await db.socialProfile.count({ where: { handle: "link_junk" } }), 0);

  // A professional account: Instagram's figures are saved, the typed box is ignored, the public posts are kept.
  const pro = await addCreator({ ...base, url: "https://www.instagram.com/link_pro/", followers: "99" }, who);
  assert.ok(pro.ok && !pro.existed);
  const proProfile = await profileOf("link_pro");
  assert.deepEqual([proProfile.followers, proProfile.source, proProfile.fetchNote, proProfile.engagementRate], [5000, "meta_free", null, 2.2]);
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: pro.influencerId } })).name, "Name of link_pro", "the name comes from Instagram when none was typed");
  assert.equal(await db.profilePost.count({ where: { socialProfileId: proProfile.id } }), 1);

  // A personal account with a typed figure: kept, marked manual, with a note saying it was typed.
  const personal = await addCreator({ ...base, url: "https://www.instagram.com/personal_link/", followers: "12.4K", name: "Ria" }, who);
  assert.ok(personal.ok);
  const personalProfile = await profileOf("personal_link");
  assert.deepEqual([personalProfile.followers, personalProfile.source, personalProfile.lastFetchedAt, personalProfile.fetchNote], [12_400, "manual", null, TYPED_FOLLOWERS_NOTE]);
  // Without a typed figure the note says why Instagram shared nothing; adding still worked.
  assert.ok((await addCreator({ ...base, url: "https://www.instagram.com/personal_bare/" }, who)).ok);
  const bare = await profileOf("personal_bare");
  assert.deepEqual([bare.followers, bare.fetchNote], [null, ENRICH_NOTES.not_professional]);
  // Meta's rate limit never blocks adding either.
  assert.ok((await addCreator({ ...base, url: "https://www.instagram.com/limited_link/" }, who)).ok);

  // Already in Setu without followers (an old manual row): pasting the link again fills the missing figures only.
  const old = await db.influencer.create({ data: { name: "Old Row", profiles: { create: { platform: "instagram", handle: "link_old", bio: "Typed bio" } } } });
  const again = await addCreator({ ...base, url: "https://www.instagram.com/link_old/" }, who);
  assert.ok(again.ok && again.existed && again.influencerId === old.id);
  const filled = await profileOf("link_old");
  assert.deepEqual([filled.followers, filled.source, filled.bio, filled.engagementRate], [5000, "meta_free", "Typed bio", 2.2], "followers filled, the typed bio kept");
  assert.equal((await db.influencer.findUniqueOrThrow({ where: { id: old.id } })).name, "Old Row", "an existing name is never replaced");

  // Followers someone typed by hand are never overwritten, and Instagram is not even asked.
  await db.influencer.create({ data: { name: "Typed Row", profiles: { create: { platform: "instagram", handle: "link_typed", followers: 777 } } } });
  assert.ok((await addCreator({ ...base, url: "https://www.instagram.com/link_typed/", followers: "5" }, who)).ok);
  assert.equal((await profileOf("link_typed")).followers, 777);
  assert.equal(graphCalls.filter((call) => call.includes("link_typed")).length, 0);

  // A known personal account without followers: the typed figure fills it.
  await db.influencer.create({ data: { name: "Personal Old", profiles: { create: { platform: "instagram", handle: "personal_old" } } } });
  assert.ok((await addCreator({ ...base, url: "https://www.instagram.com/personal_old/", followers: "3,100" }, who)).ok);
  const personalOld = await profileOf("personal_old");
  assert.deepEqual([personalOld.followers, personalOld.source, personalOld.fetchNote], [3_100, "manual", TYPED_FOLLOWERS_NOTE]);

  // The form sends the typed box through the same add.
  const actions = readFileSync("src/actions/influencers.ts", "utf8");
  assert.ok(actions.includes('followers: optionalField(formData, "followers")'));
});

test("Add creator form: a pasted link is read for name and followers, signed in, rate-limited and inside the person's brand", async () => {
  const { previewCreatorLinkFor, PERSONAL_ACCOUNT_NOTE } = await import("@/lib/creator-preview");
  const { addCreator } = await import("@/lib/add-creator");
  const { followersAfterPreview, nameAfterPreview } = await import("@/lib/name-fill");
  const { allowed } = await import("@/lib/brand-scope");
  const person = (name: string) => db.user.create({ data: { name, email: `${name}@link-preview.example`, passwordHash: "x" } });
  const [cpcUser, ridhiUser] = await Promise.all([person("cpc-preview"), person("ridhi-preview")]);
  const cpc = allowed({ id: cpcUser.id, brandId: "cotton-print-club", viewBrand: "cotton-print-club" });
  const ridhi = allowed({ id: ridhiUser.id, brandId: "ridhi", viewBrand: "ridhi" });
  const cpcCampaign = await db.campaign.create({ data: { name: "Preview CPC", brandId: "cotton-print-club", brief: "x", nicheKeywords: [], negativeKeywords: [] } });
  const added = await addCreator({ url: "https://www.instagram.com/preview_cpc/", amazonHandle: "", name: "CPC Secret Name", email: null, location: null, campaignId: cpcCampaign.id }, { userId: cpcUser.id, scope: cpc });
  assert.ok(added.ok);

  // A new professional account: name, followers and a bio snippet from Instagram; nothing written.
  const before = await db.influencer.count();
  const fresh = await previewCreatorLinkFor("https://www.instagram.com/preview_new/?hl=en", ridhi);
  assert.ok(fresh.ok);
  assert.deepEqual([fresh.handle, fresh.name, fresh.followers, fresh.professional, fresh.known, fresh.note], ["preview_new", "Name of preview_new", 5000, true, null, null]);
  assert.equal(await db.influencer.count(), before, "a preview writes nothing");

  // Another brand's creator: never named, their record never linked; only Instagram's own public figures are shown.
  const theirs = await previewCreatorLinkFor("https://www.instagram.com/preview_cpc/", ridhi);
  assert.ok(theirs.ok);
  assert.equal(theirs.known, null);
  assert.ok(!JSON.stringify(theirs).includes("CPC Secret Name") && !JSON.stringify(theirs).includes(added.influencerId));
  // The own brand sees the link to their creator, and the saved figure without asking Instagram again.
  const calls = graphCalls.length;
  const mine = await previewCreatorLinkFor("https://www.instagram.com/preview_cpc/", cpc);
  assert.ok(mine.ok);
  assert.deepEqual([mine.known, mine.followers, graphCalls.length], [{ kind: "mine", id: added.influencerId, name: "CPC Secret Name" }, 5000, calls]);

  // Personal account, other platforms, bad links: a plain note or error, never a crash.
  const personal = await previewCreatorLinkFor("https://www.instagram.com/personal_preview/", ridhi);
  assert.ok(personal.ok);
  assert.deepEqual([personal.followers, personal.professional, personal.note], [null, false, PERSONAL_ACCOUNT_NOTE]);
  const tiktok = await previewCreatorLinkFor("https://www.tiktok.com/@preview_tok", ridhi);
  assert.ok(tiktok.ok && tiktok.followers === null && tiktok.note !== null);
  assert.equal((await previewCreatorLinkFor("not a link", ridhi)).ok, false);

  // The Name box: filled when empty or still holding the last filled name, never over what the person typed.
  assert.equal(nameAfterPreview("", null, "Maya"), "Maya");
  assert.equal(nameAfterPreview("  ", null, "Maya"), "Maya");
  assert.equal(nameAfterPreview("Maya", "Maya", "Noah"), "Noah", "a name filled in by Setu is replaced by the next link's");
  assert.equal(nameAfterPreview("Maya K", "Maya", "Noah"), "Maya K", "a name the person typed is kept");
  assert.equal(nameAfterPreview("Typed", null, "Maya"), "Typed");
  assert.equal(nameAfterPreview("", null, null), "");
  assert.equal(nameAfterPreview("Brand A", "Brand A", null), "", "the last link's name is cleared when the new link gives none");
  assert.equal(nameAfterPreview("Typed", "Brand A", null), "Typed", "a typed name stays when the new link gives none");
  // The Followers box gets Instagram's figure the same way, so it is sent with the add even if Meta fails then.
  assert.equal(followersAfterPreview("", null, 12400), "12400");
  assert.equal(followersAfterPreview("12400", "12400", 800), "800");
  assert.equal(followersAfterPreview("12.4K", "12400", 800), "12.4K", "a typed figure is kept");
  assert.equal(followersAfterPreview("12400", "12400", null), "", "the last link's figure is cleared when the new link gives none");

  // The action: signed in first, then the per-person limit, then the person's own brand scope.
  const actions = readFileSync("src/actions/influencers.ts", "utf8");
  const action = actions.slice(actions.indexOf("export async function previewCreatorLink"), actions.indexOf("export async function addProfileToInfluencer"));
  const order = ["await requireUser()", "hitRateLimit(RATE_LIMITS.linkPreview, user.id)", "previewCreatorLinkFor(url, allowed(user))"].map((part) => action.indexOf(part));
  assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > order[index - 1])), "signed in, limited, then brand-scoped");
  // The form reads on paste, on leaving the box and when opened with a link, and has the optional Followers box.
  const form = readFileSync("src/components/add-influencer-form.tsx", "utf8");
  assert.ok(form.includes("previewCreatorLink(url)") && form.includes("onPaste=") && form.includes("onBlur=") && form.includes("if (defaultUrl) void read(defaultUrl);"));
  assert.ok(form.includes('name="followers"') && form.includes("nameAfterPreview(nameBox.value, lastFilledName.current, result?.ok ? result.name : null)"));
  assert.ok(form.includes("ref={followersRef}") && form.includes("followersAfterPreview(followersBox.value, lastFilledFollowers.current, result?.ok ? result.followers : null)"));
});

test("Yahika 10 Dec: a creator picks up to their limit, the team edits the link's products and limit, and the same link keeps working", async () => {
  const { recordSelection } = await import("@/lib/selection-flow");
  const { saveLinkSettings } = await import("@/lib/selection-edit");
  const { allowed } = await import("@/lib/brand-scope");
  const { user, campaign } = await makeUserAndCampaign("yh-limit", ["bedding"]);
  const amazonUrl = "https://www.amazon.com/dp/B0YHTEST01";
  const make = (sku: string, asin: string) => db.product.create({ data: { brandId: "test", sku, asin, title: "Quilt", color: sku, stock: 5, amazonUrl } });
  const [a, b, c] = [await make("YH-A", "B0YHTEST01"), await make("YH-B", "B0YHTEST02"), await make("YH-C", "B0YHTEST03")];
  await db.campaign.update({ where: { id: campaign.id }, data: { featuredProductIds: [a.id, b.id] } });
  const token = "yh-token-aaaaaaaaaaaaaaaaaaaaaaa";
  const creator = await makeCreatorWithLink(campaign.id, "yh_limit", token);
  const who = { userId: user.id, userName: user.name, scope: allowed({ id: user.id, brandId: null, viewBrand: null }) };

  // One piece by default: two are refused.
  assert.equal((await recordSelection(token, [a.id, b.id], usAddress(), "yh@example.com")).ok, false, "over the default limit of 1");
  // The limit is checked: 0 and 6 are refused, nothing changes.
  assert.equal((await saveLinkSettings(creator.id, { limit: 6, productIds: null }, who)).ok, false);
  assert.equal((await saveLinkSettings(creator.id, { limit: 0, productIds: null }, who)).ok, false);
  // Product C is not the campaign's, but the team may offer it to this creator alone.
  assert.equal((await recordSelection(token, [c.id], usAddress(), "yh@example.com")).ok, false, "C is not offered yet");
  assert.equal((await saveLinkSettings(creator.id, { limit: 2, productIds: [b.id, c.id] }, who)).ok, true);
  const saved = await readCreator(creator.id);
  assert.equal(saved.selectionLimit, 2);
  assert.deepEqual(saved.selectionProductIds, [b.id, c.id]);
  assert.equal(saved.selectionToken, token, "the creator keeps the same link");
  assert.equal((await recordSelection(token, [a.id], usAddress(), "yh@example.com")).ok, false, "A was taken off this creator's link");
  assert.equal((await recordSelection(token, [a.id, b.id, c.id], usAddress(), "yh@example.com")).ok, false, "three is over the limit of 2");
  const chosen = await recordSelection(token, [b.id, c.id], usAddress(), "yh@example.com");
  assert.equal(chosen.ok, true);
  const gift = await db.giftOrder.findFirstOrThrow({ where: { campaignCreatorId: creator.id }, include: { lines: true } });
  assert.deepEqual(gift.lines.map((line) => line.productId).sort(), [b.id, c.id].sort(), "one gift with both pieces");
  // Once the creator has chosen, the link is no longer edited here.
  assert.equal((await saveLinkSettings(creator.id, { limit: 3, productIds: null }, who)).ok, false);
});

test("Yahika 10 Dec: Facebook post links, raw content wording, Ridhi without Amazon tools", async () => {
  const { postPlatform, facebookNameFrom } = await import("@/lib/content-upload");
  const { amazonShown } = await import("@/lib/brands");
  const { amazonFiltersShown } = await import("@/lib/ranking");
  const { cleanSelectionLimit, offeredProductIds } = await import("@/lib/selection");
  assert.equal(postPlatform("https://www.facebook.com/someone/posts/123"), "facebook");
  assert.equal(postPlatform("https://fb.watch/abc/"), "facebook");
  assert.equal(postPlatform("https://www.instagram.com/reel/xyz/"), "instagram");
  assert.equal(postPlatform("https://youtu.be/abc"), "youtube");
  assert.equal(postPlatform("https://example.com/post"), null);
  assert.equal(facebookNameFrom("https://www.facebook.com/jane.home/posts/1"), "jane.home");
  assert.equal(facebookNameFrom("https://www.facebook.com/watch/?v=1"), null);
  assert.equal(cleanSelectionLimit("3"), 3);
  assert.equal(cleanSelectionLimit(9), null);
  assert.deepEqual(offeredProductIds({ selectionProductIds: [], campaign: { featuredProductIds: ["x"] } }), ["x"]);
  assert.deepEqual(offeredProductIds({ selectionProductIds: ["y"], campaign: { featuredProductIds: ["x"] } }), ["y"]);
  assert.equal(amazonShown("ridhi"), false);
  assert.equal(amazonShown("cotton-print-club"), true);
  assert.equal(amazonShown(null), true, "an admin's all-brands view keeps Amazon");
  assert.equal(amazonFiltersShown({ brandId: "ridhi" }), false);
  const upload = readFileSync("src/app/upload/[token]/dropbox-button.tsx", "utf8");
  assert.ok(upload.includes("Upload raw content") && !upload.includes("raw clips"));
});
