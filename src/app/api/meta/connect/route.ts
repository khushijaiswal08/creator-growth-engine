import { NextResponse } from "next/server";
import { appBaseUrl } from "@/lib/app-url";
import { withBase } from "@/lib/base-path";
import { cookieOptions, loginDialogUrl, missingMetaLoginSettings, newOAuthState, STATE_COOKIE, STATE_TTL_SECONDS } from "@/lib/meta-connection";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Admin › Connected services › "Connect Instagram with Facebook": starts Facebook Login for Business. A random
 * state goes into a short-lived httpOnly cookie and is checked when Facebook sends the person back.
 */
export async function GET() {
  const user = await requireUser();
  if (user.role !== "admin") return new Response("Not found", { status: 404 });
  const base = await appBaseUrl();
  if (missingMetaLoginSettings().length > 0 || !process.env.AUTH_SECRET?.trim()) {
    return NextResponse.redirect(`${base}/admin?meta=missing#instagram`);
  }
  const state = newOAuthState();
  const response = NextResponse.redirect(loginDialogUrl(`${base}/api/meta/callback`, state));
  response.cookies.set(STATE_COOKIE, state, cookieOptions(STATE_TTL_SECONDS, withBase("/api/meta")));
  response.headers.set("Cache-Control", "no-store");
  return response;
}
