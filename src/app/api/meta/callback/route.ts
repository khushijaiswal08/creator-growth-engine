import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { appBaseUrl } from "@/lib/app-url";
import { withBase } from "@/lib/base-path";
import { stateMatches } from "@/lib/meta-connection-crypto";
import { MetaGraphError } from "@/lib/meta-graph";
import { CONNECTION_COOKIE, connectionFromUserToken, cookieOptions, exchangeCode, missingMetaLoginSettings, sealedConnection, STATE_COOKIE } from "@/lib/meta-connection";
import { CONNECTION_TTL_SECONDS } from "@/lib/meta-connection-crypto";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Facebook sends the admin back here after Facebook Login for Business. Checks the state, swaps the code for a
 * token, picks the brand's Page and Instagram account, and keeps the Page token in a sealed one-hour cookie.
 * Only a short result code goes back in the address (never a token, code or message from Meta).
 */
export async function GET(request: Request) {
  const user = await requireUser();
  if (user.role !== "admin") return new Response("Not found", { status: 404 });
  const base = await appBaseUrl();
  const back = (result: string) => {
    const response = NextResponse.redirect(`${base}/admin?meta=${result}#instagram`);
    response.cookies.set(STATE_COOKIE, "", cookieOptions(0, withBase("/api/meta")));
    response.headers.set("Cache-Control", "no-store");
    return response;
  };

  const params = new URL(request.url).searchParams;
  const expected = (await cookies()).get(STATE_COOKIE)?.value;
  if (!stateMatches(expected, params.get("state"))) return back("state");
  if (params.get("error") || params.get("error_reason")) return back(params.get("error_reason") === "user_denied" || params.get("error") === "access_denied" ? "denied" : "failed");
  const code = params.get("code");
  if (!code) return back("failed");
  if (missingMetaLoginSettings().length > 0) return back("missing");

  try {
    const userToken = await exchangeCode(code, `${base}/api/meta/callback`);
    const connection = await connectionFromUserToken(userToken, user.id);
    if ("error" in connection) return back(connection.error.includes("IG_BUSINESS_ID") ? "wrong-account" : "no-instagram");
    const response = back(connection.note ? "connected-first" : "connected");
    response.cookies.set(CONNECTION_COOKIE, sealedConnection(connection), cookieOptions(CONNECTION_TTL_SECONDS));
    return response;
  } catch (error) {
    // MetaGraphError messages are secret-free and the calls are already in the ApiCall log; nothing else is kept.
    return back(error instanceof MetaGraphError && error.kind === "permission" ? "permission" : "failed");
  }
}
