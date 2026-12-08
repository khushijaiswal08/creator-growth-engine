/**
 * The address prefix the portal is served under.
 *
 *   Netlify (today):            NEXT_PUBLIC_BASE_PATH not set  -> ""      (pages at /today, /login, ...)
 *   Company droplet (planned):  NEXT_PUBLIC_BASE_PATH=/setu    -> "/setu" (pages at /setu/today, ...)
 *
 * It is fixed when the app is built (Next copies NEXT_PUBLIC_ values into the code), so it must be set
 * before `pnpm build`, not only when the server starts. next.config.ts refuses a malformed value.
 *
 * What already adds the prefix by itself, so do NOT wrap these: <Link href>, redirect() and
 * router.push() from next/navigation, revalidatePath(), and /_next files.
 * What does NOT, so wrap these with withBase(): a plain <a href>, <form action>, fetch("/..."),
 * window.location, a Location header in a route, CSS url(/...), the service worker address, and
 * cookie paths.
 */
export const BASE_PATH: string = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/+$/, "");

/** "/today" -> "/setu/today" under a prefix; unchanged without one. Leaves full addresses, "#..." and "?..." alone, and never adds the prefix twice. */
export function withBase(path: string): string {
  if (!BASE_PATH || !path.startsWith("/") || path.startsWith("//")) return path;
  if (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`) || path.startsWith(`${BASE_PATH}?`) || path.startsWith(`${BASE_PATH}#`)) return path;
  return path === "/" ? `${BASE_PATH}/` : `${BASE_PATH}${path}`;
}

/** "/setu/today" -> "/today": the in-app path of a full request path. Unchanged when there is no prefix or the path lacks it. */
export function stripBase(pathname: string): string {
  if (!BASE_PATH) return pathname;
  if (pathname === BASE_PATH) return "/";
  return pathname.startsWith(`${BASE_PATH}/`) ? pathname.slice(BASE_PATH.length) : pathname;
}

/** The path cookies are scoped to: the prefix, so the portal's cookies are never sent to other apps on the same host. */
export const COOKIE_PATH: string = BASE_PATH || "/";

/** Adds the address prefix to a configured address that lacks it. Unchanged when there is no prefix. */
export function withPrefix(address: string): string {
  if (!BASE_PATH) return address;
  // Already prefixed only when the address's path IS the prefix ("https://host/setu"), not merely ends in it ("/foo-setu").
  let path: string;
  try {
    path = new URL(address).pathname.replace(/\/+$/, "");
  } catch {
    path = address.replace(/\/+$/, "");
  }
  return path === BASE_PATH ? address : `${address}${BASE_PATH}`;
}
