import { z } from "zod";
import { automationUserId } from "@/lib/automation";
import { db } from "@/lib/db";
import { importErpProducts, type ErpProduct, type ProductImportReport } from "@/lib/products";

/**
 * The product list from the company ERP (24 Nov 2026). Umesh's ERP keeps every seller account's Amazon
 * listings in the company Supabase and serves them, read only, at one web address as JSON. Setu
 * reads it about once an hour (and when an admin presses "Sync now"), so new Amazon listings, stock
 * and live/not-live changes arrive without anyone uploading a file. The rules for what changes
 * are the same as the Amazon report's (importErpProducts in src/lib/products.ts).
 *
 * Settings (Netlify variables, never in the code or a chat):
 *   ERP_PRODUCTS_URL         the creator-products address
 *   ERP_PRODUCTS_KEY         the key Umesh sends
 *   ERP_PRODUCTS_KEY_HEADER  optional: the header the key goes in. Default "Authorization", sent as
 *                            "Bearer <key>"; any other header name gets the key as it is.
 *
 * The ERP rebuilds the list every hour and answers 304 when nothing changed since the ETag we
 * send back (If-None-Match), so most reads cost almost nothing.
 */

const SERVICE = "erp_products";
const RUN_TRIGGER = "erp_products";
/** A read is due when the last good one is older than this. */
export const ERP_PRODUCTS_EVERY_MS = 55 * 60 * 1000;
const MAX_PRODUCTS = 20_000;

export function erpProductsConfigured(): boolean {
  return Boolean(process.env.ERP_PRODUCTS_URL?.trim() && process.env.ERP_PRODUCTS_KEY?.trim());
}

const text = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((value) => value?.trim() || null);

const numberOrText = z
  .union([z.number(), z.string().trim().regex(/^-?\d+(?:\.\d+)?$/).transform(Number), z.literal("")])
  .nullish()
  .transform((value) => (typeof value === "number" && Number.isFinite(value) ? value : null));

const productSchema = z.object({
  sku: z.string().trim().min(1).max(150),
  asin: text(20),
  brand: z.string().trim().max(60),
  title: z.string().max(600).nullish().transform((value) => value?.trim() ?? ""),
  colour: text(150),
  size: text(150),
  image_url: text(500),
  // Optional extra photos: anything odd in them (a null entry, too many, a very long address) drops the odd
  // part, never the product. A product the ERP lists must never be hidden over its photos.
  image_urls: z
    .unknown()
    .optional()
    .transform((value) => (Array.isArray(value) ? value.filter((url): url is string => typeof url === "string" && url.length <= 500).slice(0, 20) : null)),
  amazon_url: text(500),
  // Required: a row that does not say whether it is live is unreadable (never quietly "not live", which would hide it).
  is_live: z.union([z.boolean(), z.literal("true"), z.literal("false")]).transform((value) => value === true || value === "true"),
  // Numbers, or numbers written as text (some databases send numeric columns that way).
  fba_stock: numberOrText,
  price_usd: numberOrText,
});

const replySchema = z.object({
  ok: z.literal(true),
  refreshed_at: z.string().max(40).nullish(),
  products: z.array(z.unknown()).max(MAX_PRODUCTS),
});

export type ErpProductsResult = {
  /** "updated": the list was read and applied; "unchanged": 304 or nothing differed; "skipped": not due or not set up. */
  outcome: "updated" | "unchanged" | "failed" | "skipped";
  message: string;
  report?: ProductImportReport;
};

type RunSummary = { outcome: ErpProductsResult["outcome"]; message: string; etag?: string | null; refreshedAt?: string | null; badRows?: number };

/** The last read, for the Products page and for the ETag. */
export async function lastErpProductsRun(): Promise<{ at: Date; summary: RunSummary } | null> {
  const run = await db.automationRun.findFirst({ where: { trigger: RUN_TRIGGER }, orderBy: { finishedAt: { sort: "desc", nulls: "last" } }, select: { startedAt: true, summary: true } });
  return run ? { at: run.startedAt, summary: (run.summary ?? {}) as RunSummary } : null;
}

/**
 * Whether a read is due: the last attempt, good or failed, is older than ERP_PRODUCTS_EVERY_MS. A failed
 * read therefore waits an hour like a good one (as its message says), instead of retrying every tick.
 */
export async function erpProductsDue(now = new Date()): Promise<boolean> {
  if (!erpProductsConfigured()) return false;
  const last = await db.automationRun.findFirst({ where: { trigger: RUN_TRIGGER }, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
  return !last || now.getTime() - last.startedAt.getTime() >= ERP_PRODUCTS_EVERY_MS;
}

async function lastGoodRun(): Promise<{ at: Date; etag: string | null } | null> {
  const runs = await db.automationRun.findMany({ where: { trigger: RUN_TRIGGER }, orderBy: { startedAt: "desc" }, take: 20, select: { startedAt: true, summary: true } });
  const good = runs.find((run) => {
    const outcome = (run.summary as RunSummary | null)?.outcome;
    return outcome === "updated" || outcome === "unchanged";
  });
  return good ? { at: good.startedAt, etag: (good.summary as RunSummary).etag ?? null } : null;
}

/** Keeps a key out of anything stored or shown. */
function redact(message: string, key: string): string {
  return key ? message.split(key).join("[key]") : message;
}

async function record(startedAt: Date, summary: RunSummary): Promise<void> {
  await db.automationRun.create({ data: { trigger: RUN_TRIGGER, startedAt, finishedAt: new Date(), summary } });
}

async function logCall(status: number | null, ok: boolean, error: string | null): Promise<void> {
  await db.apiCall.create({ data: { service: SERVICE, label: "product list", status, ok, error } });
}

/**
 * Reads the ERP's product list and applies it. `force` (an admin's "Sync now") reads even when the
 * last read is recent and sends no ETag, so the whole list is checked again.
 */
export async function syncErpProducts(options: { now?: Date; force?: boolean; userId?: string; timeoutMs?: number } = {}): Promise<ErpProductsResult> {
  const now = options.now ?? new Date();
  if (!erpProductsConfigured()) return { outcome: "skipped", message: "The ERP product list is not set up (ERP_PRODUCTS_URL and ERP_PRODUCTS_KEY)." };
  if (!options.force && !(await erpProductsDue(now))) return { outcome: "skipped", message: "Read less than an hour ago." };
  const last = await lastGoodRun();

  const key = process.env.ERP_PRODUCTS_KEY!.trim();
  const header = process.env.ERP_PRODUCTS_KEY_HEADER?.trim() || "Authorization";
  const headers: Record<string, string> = { accept: "application/json" };
  headers[header] = header.toLowerCase() === "authorization" ? `Bearer ${key}` : key;
  const etag = options.force ? null : (last?.etag ?? null);
  if (etag) headers["if-none-match"] = etag;

  const fail = async (status: number | null, message: string): Promise<ErpProductsResult> => {
    const safe = redact(message, key).slice(0, 500);
    await logCall(status, false, safe);
    await record(now, { outcome: "failed", message: safe });
    return { outcome: "failed", message: safe };
  };

  let response: Response;
  try {
    response = await fetch(process.env.ERP_PRODUCTS_URL!.trim(), { headers, cache: "no-store", signal: AbortSignal.timeout(options.timeoutMs ?? 6_000) });
  } catch (error) {
    return fail(null, `The ERP did not answer in time (${error instanceof Error ? error.name : "network error"}). It is tried again next hour.`);
  }
  if (response.status === 304) {
    await logCall(304, true, null);
    await record(now, { outcome: "unchanged", message: "Nothing changed in the ERP since the last read.", etag });
    return { outcome: "unchanged", message: "Nothing changed in the ERP since the last read." };
  }
  if (response.status === 401 || response.status === 403) return fail(response.status, "The ERP refused Creator Setu's key. ERP_PRODUCTS_KEY (and the header it goes in) must match what Umesh set.");
  if (response.status === 400) return fail(400, "The ERP said the request was not right (400). Check ERP_PRODUCTS_URL.");
  if (!response.ok) return fail(response.status, `The ERP answered ${response.status}. It is tried again next hour.`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return fail(response.status, "The ERP's answer was not JSON. Nothing was changed.");
  }
  const reply = replySchema.safeParse(body);
  if (!reply.success) return fail(response.status, "The ERP's answer was not the product list Setu expects. Nothing was changed.");

  const rows: ErpProduct[] = [];
  let badRows = 0;
  for (const raw of reply.data.products) {
    const row = productSchema.safeParse(raw);
    if (row.success) rows.push(row.data);
    else badRows += 1;
  }
  // A list that is mostly unreadable is not applied: hiding products on a bad read would empty the shop window.
  if (rows.length === 0 || badRows * 10 > reply.data.products.length) return fail(response.status, `${badRows.toLocaleString("en-US")} of ${reply.data.products.length.toLocaleString("en-US")} products in the ERP's answer could not be read. Nothing was changed.`);

  const userId = options.userId ?? (await automationUserId());
  let report: ProductImportReport;
  try {
    report = await importErpProducts(rows, { userId, fileName: "the ERP" });
  } catch (error) {
    // The changes are written in one transaction: nothing was changed, and the failure is on record.
    return fail(response.status, `Applying the ERP's list failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}). Nothing was changed.`);
  }
  if (!report || report.error) return fail(response.status, report?.error ?? "The ERP's list could not be applied. Nothing was changed.");
  const changedAnything = (report.added ?? 0) + (report.updated ?? 0) + (report.hidden ?? 0) > 0;
  const message = `${report.headline}${badRows > 0 ? ` ${badRows.toLocaleString("en-US")} unreadable ${badRows === 1 ? "row was" : "rows were"} left out.` : ""}`;
  await logCall(response.status, true, null);
  await record(now, { outcome: changedAnything ? "updated" : "unchanged", message, etag: response.headers.get("etag"), refreshedAt: reply.data.refreshed_at ?? null, badRows });
  return { outcome: changedAnything ? "updated" : "unchanged", message, report };
}
