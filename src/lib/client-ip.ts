import { BASE_PATH } from "@/lib/base-path";

/**
 * The caller's address, for rate limits and the sign-in lockout.
 *
 * Netlify (no address prefix): unchanged from before. Netlify's own x-nf-client-connection-ip when asked for,
 * then the first x-forwarded-for entry, then x-real-ip.
 *
 * Company droplet (built with NEXT_PUBLIC_BASE_PATH, behind the droplet's nginx): nginx sets X-Real-IP to the
 * address that actually connected ($remote_addr) and overwrites X-Forwarded-For with it. A visitor can type any
 * x-nf-client-connection-ip or x-forwarded-for they like, so neither the Netlify header nor the FIRST
 * x-forwarded-for entry is trusted there: x-real-ip first, then the LAST x-forwarded-for entry (the one the
 * nearest proxy, ours, added).
 */
export function addressFrom(headers: Pick<Headers, "get"> | undefined, options: { netlifyHeader: boolean }): string {
  if (!headers) return "unknown";
  if (BASE_PATH) {
    const forwarded = headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean);
    return headers.get("x-real-ip")?.trim() || forwarded?.at(-1) || "unknown";
  }
  const netlify = options.netlifyHeader ? headers.get("x-nf-client-connection-ip")?.trim() : undefined;
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return netlify || forwarded || headers.get("x-real-ip")?.trim() || "unknown";
}
