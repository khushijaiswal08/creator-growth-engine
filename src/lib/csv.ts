import type { CreatorStatus, Platform } from "@prisma/client";
import Papa from "papaparse";
import { normalizeAmazonHandle } from "@/lib/amazon-handle";
import { normalizeHandle, parsePlatform } from "@/lib/profile-url";
import { parseCreatorStatus } from "@/lib/status";

const CSV_COLUMNS = [
  "handle",
  "platform",
  "name",
  "email",
  "followers",
  "location",
  "campaign",
  "status",
  "notes",
  "owner_email",
  "amazon_handle",
] as const;

const CSV_REQUIRED_COLUMNS = ["handle", "platform"] as const;

/** Other names a sheet may give the Amazon handle column (after normalizeHeader): "Amazon", "Amazon storefront". */
const AMAZON_HANDLE_ALIASES = new Set(["amazon", "amazon_handle", "amazon_storefront", "amazon_shop", "amazon_storefront_handle"]);

export const CSV_MAX_ROWS = 2000;

type CsvRow = {
  /** Spreadsheet row number, counting the header as row 1. */
  row: number;
  platform: Platform;
  handle: string;
  name: string | null;
  email: string | null;
  followers: number | null;
  location: string | null;
  campaign: string | null;
  status: CreatorStatus | null;
  notes: string | null;
  ownerEmail: string | null;
  /** The creator's Amazon storefront handle, when the row gives one (7 Dec 2026). */
  amazonHandle: string | null;
  /** Problems with optional cells; the row is still imported. */
  warnings: string[];
};

/** A row with an Amazon handle and no social profile (7 Dec 2026: Amazon Creator Connections creators). */
export type AmazonCsvRow = Omit<CsvRow, "platform" | "handle" | "amazonHandle"> & { platform: null; handle: null; amazonHandle: string };

type CsvRowError = { row: number; handle: string; platform: string; reason: string };

type CsvParseResult =
  | { ok: false; error: string }
  | { ok: true; rows: CsvRow[]; amazonRows: AmazonCsvRow[]; errors: CsvRowError[]; ignoredColumns: string[] };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

/** "12,500" -> 12500, "12.5k" -> 12500, "1.2M" -> 1200000. */
function parseFollowers(raw: string): number | null {
  const match = /^([\d.,]+)\s*([km])?$/i.exec(raw.trim());
  if (!match) return null;
  const suffix = match[2]?.toLowerCase();
  const digits = suffix ? match[1].replace(/,/g, "") : match[1].replace(/[.,](?=\d{3}\b)/g, "");
  const value = Number(digits);
  if (!Number.isFinite(value)) return null;
  const scaled = Math.round(value * (suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1));
  return scaled >= 0 && scaled <= 2_000_000_000 ? scaled : null;
}

/** "Order Number" -> "order_number": trimmed, lower case, spaces and dashes to underscores. */
export function normalizeHeader(header: string): string {
  return header.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * Why a file cannot be a CSV at all, or null when it can. A zip or an Excel
 * workbook (both start with "PK") read as text turns into garbage, and the
 * garbage then shows up as column names in the "missing columns" error.
 */
export function unreadableFileReason(text: string): string | null {
  if (text.startsWith("PK\u0003\u0004")) {
    return "This is a zip or Excel file, not a CSV. Unzip it and choose one .csv file from inside, or in Excel use File, Save As, CSV.";
  }
  const start = text.slice(0, 2000);
  if (start.includes("\u0000") || (start.match(/�/g)?.length ?? 0) > 5) {
    return "This does not look like a text file. Save it as a CSV (comma separated values) and choose that file.";
  }
  return null;
}

export function parseCreatorCsv(text: string): CsvParseResult {
  const unreadable = unreadableFileReason(text);
  if (unreadable) return { ok: false, error: unreadable };
  const parsed = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: "greedy",
    // "Amazon", "Amazon handle" and "Amazon storefront" all mean the amazon_handle column.
    transformHeader: (header) => {
      const name = normalizeHeader(header);
      return AMAZON_HANDLE_ALIASES.has(name) ? "amazon_handle" : name;
    },
  });

  const headers = parsed.meta.fields ?? [];
  // A list of Amazon creators may have no handle or platform column at all: amazon_handle is enough then.
  const amazonOnly = headers.includes("amazon_handle") && !headers.includes("handle") && !headers.includes("platform");
  const missing = amazonOnly ? [] : CSV_REQUIRED_COLUMNS.filter((column) => !headers.includes(column));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Missing required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Found: ${headers.join(", ") || "none"}. This screen imports creator lists, one row per creator with a handle and a platform; shipment and sales sheets are not loaded here.`,
    };
  }
  if (parsed.data.length > CSV_MAX_ROWS) {
    return {
      ok: false,
      error: `The file has ${parsed.data.length} rows. Import at most ${CSV_MAX_ROWS} rows at a time.`,
    };
  }

  const known = new Set<string>(CSV_COLUMNS);
  const ignoredColumns = headers.filter((header) => header && !known.has(header));

  const rows: CsvRow[] = [];
  const amazonRows: AmazonCsvRow[] = [];
  const errors: CsvRowError[] = [];

  parsed.data.forEach((record, index) => {
    const row = index + 2;
    const cell = (column: (typeof CSV_COLUMNS)[number]) => (record[column] ?? "").trim();

    const rawHandle = cell("handle");
    const rawPlatform = cell("platform");
    const rawAmazon = cell("amazon_handle");
    const reject = (reason: string) =>
      errors.push({ row, handle: rawHandle || rawAmazon, platform: rawPlatform || (rawAmazon ? "amazon" : ""), reason });

    const amazonHandle = rawAmazon ? normalizeAmazonHandle(rawAmazon) : null;
    // No social profile: the Amazon handle alone is enough (7 Dec 2026). Only a handle makes the row a social one: a
    // platform alone (a sheet that fills "Instagram" on every row) does not, so an Amazon-only row is still imported.
    const socialGiven = Boolean(rawHandle);
    if (!socialGiven && !rawAmazon) return reject("Handle is empty.");
    if (!socialGiven && !amazonHandle) return reject(`"${rawAmazon}" is not a valid Amazon handle.`);

    const warnings: string[] = [];
    let platform: Platform | null = null;
    let handle: string | null = null;
    if (socialGiven) {
      platform = parsePlatform(rawPlatform);
      handle = platform ? normalizeHandle(platform, rawHandle) : null;
      if (!platform || !handle) {
        const reason = platform ? `"${rawHandle}" is not a valid ${platform} handle.` : `Unknown platform "${rawPlatform}".`;
        // A valid Amazon handle still adds the creator; the social handle is left out with a note.
        if (!amazonHandle) return reject(reason);
        warnings.push(`${reason} Added by Amazon handle only.`);
        platform = null;
        handle = null;
      } else if (rawAmazon && !amazonHandle) {
        warnings.push(`Amazon handle "${rawAmazon}" is not valid and was ignored.`);
      }
    } else if (rawPlatform) {
      warnings.push(`Platform "${rawPlatform}" was given without a handle, so it was ignored.`);
    }

    let email: string | null = cell("email").toLowerCase() || null;
    if (email && !isEmail(email)) {
      warnings.push(`Email "${email}" is not valid and was ignored.`);
      email = null;
    }

    let followers: number | null = null;
    if (cell("followers")) {
      followers = parseFollowers(cell("followers"));
      if (followers === null) {
        warnings.push(`Followers "${cell("followers")}" is not a number and was ignored.`);
      }
    }

    let status: CreatorStatus | null = null;
    if (cell("status")) {
      status = parseCreatorStatus(cell("status"));
      if (!status) warnings.push(`Unknown status "${cell("status")}" was ignored.`);
    }

    let ownerEmail: string | null = cell("owner_email").toLowerCase() || null;
    if (ownerEmail && !isEmail(ownerEmail)) {
      warnings.push(`Owner email "${ownerEmail}" is not valid and was ignored.`);
      ownerEmail = null;
    }

    const rest = {
      row,
      name: cell("name") || null,
      email,
      followers,
      location: cell("location") || null,
      campaign: cell("campaign") || null,
      status,
      notes: cell("notes") || null,
      ownerEmail,
      warnings,
    };
    if (platform && handle) rows.push({ ...rest, platform, handle, amazonHandle });
    else if (amazonHandle) amazonRows.push({ ...rest, platform: null, handle: null, amazonHandle });
  });

  return { ok: true, rows, amazonRows, errors, ignoredColumns };
}

