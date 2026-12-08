import { cookies } from "next/headers";
import { auth } from "@/auth";
import { COOKIE_PATH } from "@/lib/base-path";
import { DEFAULT_GRAPH_VERSION, graphUrl, metaGraphGet, MetaGraphError, redactSecrets } from "@/lib/meta-graph";
import {
  CONNECTION_TTL_SECONDS,
  grantedPermissions,
  newOAuthState,
  openConnection,
  pickPage,
  sealConnection,
  type ConnectionPayload,
  type GrantedPermission,
} from "@/lib/meta-connection-crypto";

/**
 * "Connect Instagram with Facebook": Facebook Login for Business, run by an admin from Admin › Connected
 * services. Server-only (reads cookies and server settings).
 *
 * Token rule: the Page access token from the login lives only in a sealed, httpOnly cookie in the admin's
 * browser for one hour (see meta-connection-crypto.ts). It is never written to the database, a log or a URL.
 * Background runs (the scheduler) have no browser, so they keep using META_ACCESS_TOKEN from the server
 * settings.
 */

export type MetaConnection = { token: string; igUserId: string; igUsername: string | null; source: "login" | "env" };

export const CONNECTION_COOKIE = "setu-meta-connection";
export const STATE_COOKIE = "setu-meta-oauth-state";
export const STATE_TTL_SECONDS = 10 * 60;
const SERVICE = "meta_login";

/** The settings Facebook Login needs, by name. Values are never read out. */
export const META_LOGIN_SETTINGS = ["META_APP_ID", "META_APP_SECRET", "META_LOGIN_CONFIG_ID"] as const;

export function missingMetaLoginSettings(): string[] {
  const missing: string[] = META_LOGIN_SETTINGS.filter((name) => !process.env[name]?.trim());
  // On the live site the return address for Facebook must come from APP_URL, never from the request's Host header.
  if (process.env.NODE_ENV === "production" && !process.env.APP_URL?.trim()) missing.push("APP_URL");
  return missing;
}

/** Same rule as the session cookie (auth.config.ts): Secure whenever the site is served over HTTPS. */
export function secureCookies(): boolean {
  return (
    process.env.NETLIFY === "true" ||
    process.env.VERCEL === "1" ||
    (process.env.AUTH_URL ?? "").startsWith("https://") ||
    (process.env.APP_URL ?? "").startsWith("https://")
  );
}

/** Scoped to the portal's address prefix (COOKIE_PATH: "/setu" on the droplet, "/" on Netlify) unless a narrower path is given. */
export function cookieOptions(maxAge: number, path = COOKIE_PATH) {
  return { httpOnly: true, secure: secureCookies(), sameSite: "lax" as const, path, maxAge };
}

const authSecret = () => process.env.AUTH_SECRET?.trim() ?? "";

export { newOAuthState };

/** Facebook's login dialog for our login configuration. META_OAUTH_DIALOG_BASE lets the local test kit point it at a stand-in. */
export function loginDialogUrl(redirectUri: string, state: string): string {
  const base = (process.env.META_OAUTH_DIALOG_BASE?.trim() || "https://www.facebook.com").replace(/\/+$/, "");
  const version = process.env.META_GRAPH_VERSION?.trim() || DEFAULT_GRAPH_VERSION;
  const url = new URL(`${base}/${version}/dialog/oauth`);
  url.searchParams.set("client_id", process.env.META_APP_ID?.trim() ?? "");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("config_id", process.env.META_LOGIN_CONFIG_ID?.trim() ?? "");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("override_default_response_type", "true");
  return url.toString();
}

/**
 * Swaps the login code for a user access token. The app secret and the code go in the POST body, never in the
 * URL, and neither they nor the token are logged. Throws MetaGraphError with a secret-free message.
 */
export async function exchangeCode(code: string, redirectUri: string): Promise<string> {
  const secret = process.env.META_APP_SECRET?.trim() ?? "";
  const body = new URLSearchParams({ client_id: process.env.META_APP_ID?.trim() ?? "", client_secret: secret, redirect_uri: redirectUri, code });
  let response: Response;
  try {
    response = await fetch(graphUrl("oauth/access_token", {}), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch {
    // The error text is not kept: it could quote the request.
    throw new MetaGraphError("network", "Facebook could not be reached to finish the sign-in. Try again.");
  }
  const json = (await response.json().catch(() => null)) as { access_token?: unknown; error?: { message?: string; code?: number } } | null;
  if (!response.ok || typeof json?.access_token !== "string" || !json.access_token) {
    const said = json?.error?.message ? redactSecrets(json.error.message, secret, code) : `HTTP ${response.status}`;
    throw new MetaGraphError("token", `Facebook did not accept the sign-in (code ${json?.error?.code ?? response.status}). Try connecting again. Facebook said: ${said}`, json?.error?.code ?? null, response.status);
  }
  return json.access_token;
}

/** After the login: picks the brand's Page and Instagram account and reads which permissions were granted. */
export async function connectionFromUserToken(userToken: string, userId: string): Promise<ConnectionPayload | { error: string }> {
  const accounts = await metaGraphGet<{ data?: unknown[] }>(
    userToken,
    "me/accounts",
    { fields: "name,access_token,instagram_business_account{id,username,profile_picture_url}" },
    { service: SERVICE, label: "your Facebook Pages" },
  );
  const picked = pickPage((accounts.data ?? []) as Parameters<typeof pickPage>[0], process.env.IG_BUSINESS_ID?.trim() || null);
  if ("error" in picked) return picked;
  let permissions: GrantedPermission[] = [];
  try {
    const granted = await metaGraphGet<{ data?: unknown }>(userToken, "me/permissions", {}, { service: SERVICE, label: "the permissions you granted" });
    permissions = grantedPermissions(granted.data);
  } catch {
    // The list is shown for information only; the connection works without it.
  }
  return {
    v: 1,
    token: picked.token,
    igUserId: picked.igUserId,
    igUsername: picked.igUsername,
    pageName: picked.pageName,
    permissions,
    note: picked.note,
    userId,
    expiresAt: Date.now() + CONNECTION_TTL_SECONDS * 1000,
  };
}

export function sealedConnection(payload: ConnectionPayload): string {
  return sealConnection(payload, authSecret());
}

/** The login connection kept in this browser, for the signed-in user, or null. Never throws. */
export async function readLoginConnection(): Promise<ConnectionPayload | null> {
  try {
    const [session, jar] = await Promise.all([auth(), cookies()]);
    const userId = session?.user?.id;
    if (!userId) return null;
    return openConnection(jar.get(CONNECTION_COOKIE)?.value, authSecret(), userId);
  } catch {
    // Outside a request (the scheduler) there are no cookies: fall back to the server settings.
    return null;
  }
}

/**
 * The token and Instagram account a Creator Marketplace search runs with: the one connected with Facebook
 * Login in this browser when there is one, otherwise META_ACCESS_TOKEN and IG_BUSINESS_ID from the server
 * settings, otherwise null.
 */
export async function marketplaceConnection(): Promise<MetaConnection | null> {
  const login = await readLoginConnection();
  if (login) return { token: login.token, igUserId: login.igUserId, igUsername: login.igUsername, source: "login" };
  const token = process.env.META_ACCESS_TOKEN?.trim();
  const igUserId = process.env.IG_BUSINESS_ID?.trim();
  if (token && igUserId) return { token, igUserId, igUsername: null, source: "env" };
  return null;
}

export type InstagramAccount = {
  id: string;
  username: string | null;
  name: string | null;
  profilePictureUrl: string | null;
  followers: number | null;
  mediaCount: number | null;
};

/** Reads the brand's own Instagram business account (instagram_basic). Throws MetaGraphError. */
export async function brandInstagramAccount(connection: MetaConnection): Promise<InstagramAccount> {
  const data = await metaGraphGet<{ id?: string; username?: string; name?: string; profile_picture_url?: string; followers_count?: number; media_count?: number }>(
    connection.token,
    encodeURIComponent(connection.igUserId),
    { fields: "id,username,name,profile_picture_url,followers_count,media_count" },
    { service: SERVICE, label: "the brand's Instagram account", budgetMs: 6_000 },
  );
  const picture = typeof data.profile_picture_url === "string" && data.profile_picture_url.startsWith("https://") ? data.profile_picture_url : null;
  return {
    id: data.id ?? connection.igUserId,
    username: data.username ?? connection.igUsername,
    name: data.name ?? null,
    profilePictureUrl: picture,
    followers: typeof data.followers_count === "number" ? data.followers_count : null,
    mediaCount: typeof data.media_count === "number" ? data.media_count : null,
  };
}
