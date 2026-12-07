import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The sealed cookie behind "Connect Instagram with Facebook" (Admin › Connected services). Pure functions, no
 * Next.js imports, so they can be tested on their own.
 *
 * What it holds: the Page access token Facebook Login gave us, the brand's Instagram account ID and username,
 * the Page name, and the permissions granted (names and status). It is sealed with AES-256-GCM under a key
 * derived from AUTH_SECRET with HKDF and its own label, so it shares no key with the session or anything else.
 * It lives only in the admin's browser for one hour: never in the database, a log or a URL.
 */

export type GrantedPermission = { name: string; status: string };

export type ConnectionPayload = {
  v: 1;
  /** The Page access token. Server-side only: never rendered, logged or put in a URL. */
  token: string;
  igUserId: string;
  igUsername: string | null;
  pageName: string | null;
  permissions: GrantedPermission[];
  /** A plain note for the admin screen, e.g. that several Pages had an Instagram account. */
  note: string | null;
  /** The Setu user who connected; the cookie only counts for that user. */
  userId: string;
  /** Unix ms. The cookie's max-age says the same; this guards against a browser that keeps it longer. */
  expiresAt: number;
};

export const CONNECTION_TTL_SECONDS = 60 * 60;
const VERSION_PREFIX = "v1.";
const HKDF_INFO = "meta-connection";
const HKDF_SALT = "creator-setu";
const AAD = Buffer.from("creator-setu meta-connection v1");

function deriveKey(secret: string): Buffer {
  if (!secret || secret.length < 16) throw new Error("AUTH_SECRET is missing or too short, so the Instagram connection cannot be stored.");
  return Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, 32));
}

/** Seals the payload into a cookie value: "v1.<iv>.<tag>.<ciphertext>", base64url. */
export function sealConnection(payload: ConnectionPayload, secret: string): string {
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return `${VERSION_PREFIX}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
}

const isText = (value: unknown): value is string => typeof value === "string";

/**
 * Opens a sealed cookie value. Returns null (never throws) when it was changed, sealed under another key, is
 * not ours, has expired, or belongs to a different user.
 */
export function openConnection(value: string | undefined | null, secret: string, userId: string, now = Date.now()): ConnectionPayload | null {
  if (!value || !value.startsWith(VERSION_PREFIX) || !secret) return null;
  const parts = value.slice(VERSION_PREFIX.length).split(".");
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((part) => Buffer.from(part, "base64url"));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(secret), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const parsed = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")) as Partial<ConnectionPayload>;
    if (parsed.v !== 1 || !isText(parsed.token) || !isText(parsed.igUserId) || !isText(parsed.userId) || typeof parsed.expiresAt !== "number") return null;
    if (parsed.userId !== userId || parsed.expiresAt <= now) return null;
    return {
      v: 1,
      token: parsed.token,
      igUserId: parsed.igUserId,
      igUsername: isText(parsed.igUsername) ? parsed.igUsername : null,
      pageName: isText(parsed.pageName) ? parsed.pageName : null,
      permissions: Array.isArray(parsed.permissions) ? parsed.permissions.filter((p): p is GrantedPermission => isText(p?.name) && isText(p?.status)) : [],
      note: isText(parsed.note) ? parsed.note : null,
      userId: parsed.userId,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

/** A fresh value for the OAuth "state" check. */
export function newOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time comparison of the state Facebook sent back with the one kept in the cookie. */
export function stateMatches(expected: string | undefined | null, received: string | undefined | null): boolean {
  if (!expected || !received || expected.length < 32) return false;
  // Hashing first gives equal lengths, so timingSafeEqual never throws and the length is not leaked either.
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(received).digest();
  return timingSafeEqual(a, b);
}

type PageAccount = {
  name?: string;
  access_token?: string;
  instagram_business_account?: { id?: string; username?: string; profile_picture_url?: string };
};

export type PickedPage = { token: string; igUserId: string; igUsername: string | null; pageName: string | null; note: string | null };

/**
 * Chooses the Facebook Page whose Instagram account Setu searches from: the one matching IG_BUSINESS_ID when
 * that is set, otherwise the first Page with an Instagram account (and says so when there were several).
 */
export function pickPage(pages: PageAccount[], wantedIgId: string | null): PickedPage | { error: string } {
  const usable = pages.filter((page) => isText(page.access_token) && page.access_token && isText(page.instagram_business_account?.id));
  if (usable.length === 0) {
    return { error: "None of the Facebook Pages you allowed has an Instagram business account linked. Link the brand's Instagram account to its Facebook Page, then connect again." };
  }
  const wanted = wantedIgId?.trim() || null;
  const chosen = wanted ? usable.find((page) => page.instagram_business_account?.id === wanted) : usable[0];
  if (!chosen) {
    return { error: "The Instagram account set in IG_BUSINESS_ID was not among the Pages you allowed. Connect again and tick the brand's Page." };
  }
  const note = !wanted && usable.length > 1 ? `${usable.length} Pages have an Instagram account; the first one (${chosen.name ?? "no name"}) is used. Set IG_BUSINESS_ID to choose.` : null;
  return {
    token: chosen.access_token as string,
    igUserId: chosen.instagram_business_account?.id as string,
    igUsername: chosen.instagram_business_account?.username ?? null,
    pageName: chosen.name ?? null,
    note,
  };
}

/** Keeps only permission names and their status from Meta's /me/permissions answer. */
export function grantedPermissions(data: unknown): GrantedPermission[] {
  if (!Array.isArray(data)) return [];
  return data
    .filter((row): row is { permission: string; status: string } => isText(row?.permission) && isText(row?.status))
    .map((row) => ({ name: row.permission.slice(0, 80), status: row.status.slice(0, 20) }))
    .slice(0, 40);
}
