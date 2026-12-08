import { NextRequest } from "next/server";
import { handlers } from "@/auth";
import { BASE_PATH, stripBase } from "@/lib/base-path";

/**
 * Auth.js reads the action (session, csrf, callback, ...) from the request path and expects "/api/auth/...".
 * Under an address prefix (the droplet's /setu) the prefix is taken off first, whichever way the request arrives,
 * so Auth.js always sees "/api/auth/...". Without a prefix (Netlify) Auth.js's own handlers are used as before.
 */
function withoutPrefix(request: NextRequest): NextRequest {
  const url = new URL(request.url);
  const pathname = stripBase(url.pathname);
  if (pathname === url.pathname) return request;
  url.pathname = pathname;
  return new NextRequest(url, request);
}

export const GET = BASE_PATH ? (request: NextRequest) => handlers.GET(withoutPrefix(request)) : handlers.GET;
export const POST = BASE_PATH ? (request: NextRequest) => handlers.POST(withoutPrefix(request)) : handlers.POST;
