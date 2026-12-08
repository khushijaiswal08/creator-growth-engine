import { headers } from "next/headers";
import { BASE_PATH, withPrefix } from "@/lib/base-path";

export { withPrefix };

/**
 * The site's public address, used to build links that leave the portal (selection and upload links for creators,
 * email links, the bookmarklet, Facebook's return address). APP_URL when set, otherwise taken from the current request.
 *
 * APP_URL is the FULL public address, including the address prefix when there is one:
 *   Netlify:  https://creator-growth-engine.netlify.app
 *   Droplet:  https://erp.ridhiblockprint.info/setu
 * If the prefix was left off APP_URL by mistake, it is added here, so links never miss it (and never get it twice).
 * Callers add in-app paths such as "/select/<token>" to the result.
 */
export async function appBaseUrl(): Promise<string> {
  const configured = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (configured) return withPrefix(configured);
  const incoming = await headers();
  const host = incoming.get("x-forwarded-host") ?? incoming.get("host") ?? "localhost:3000";
  const protocol = incoming.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${protocol}://${host}${BASE_PATH}`;
}
