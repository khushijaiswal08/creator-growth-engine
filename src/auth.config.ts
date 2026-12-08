import type { NextAuthConfig } from "next-auth";
import { BASE_PATH, COOKIE_PATH, stripBase, withBase } from "@/lib/base-path";

// Pages anyone may open without signing in.
const PUBLIC_PATHS = new Set(["/privacy", "/terms", "/data-deletion", "/health"]);

// Served over HTTPS (always true on Netlify and Vercel): the session cookie must then never travel over plain HTTP.
const secure =
  process.env.NETLIFY === "true" ||
  process.env.VERCEL === "1" ||
  (process.env.AUTH_URL ?? "").startsWith("https://") ||
  (process.env.APP_URL ?? "").startsWith("https://");

/**
 * Edge-safe half of the Auth.js config: no database or bcrypt imports, so the
 * middleware can use it. The credentials provider is added in auth.ts.
 */
export const authConfig = {
  // Under an address prefix (the droplet's /setu), Auth.js's own path stays "/api/auth": Next takes the prefix off
  // before the request reaches the route (and src/app/api/auth/[...nextauth]/route.ts makes sure of it). Set here
  // so that a path in AUTH_URL (which Auth.js would otherwise copy) cannot change it. On the droplet AUTH_URL MUST
  // be set, to the bare origin with no path: https://erp.ridhiblockprint.info. With a path Auth.js logs a warning on
  // every request; unset, the server inside Docker sees its own address (http://0.0.0.0:3000) instead of the
  // public one, so sign-in redirects would point there. Without a prefix nothing is set, as before.
  ...(BASE_PATH ? { basePath: "/api/auth" } : {}),
  // Auth.js sends people to these pages as plain addresses, so they carry the prefix themselves. Under a prefix an
  // Auth.js error also lands on the sign-in page (its own error page would be outside what nginx serves).
  pages: { signIn: withBase("/login"), ...(BASE_PATH ? { error: withBase("/login") } : {}) },
  session: { strategy: "jwt", maxAge: 7 * 24 * 60 * 60 },
  useSecureCookies: secure,
  cookies: {
    sessionToken: {
      name: secure ? "__Secure-authjs.session-token" : "authjs.session-token",
      // httpOnly keeps the cookie away from page scripts; secure keeps it off plain HTTP. The path is the address
      // prefix on the droplet (/setu), so the session is never sent to the other apps on that host; "/" on Netlify.
      options: { httpOnly: true, sameSite: "lax", path: COOKIE_PATH, secure },
    },
    // Under a prefix, Auth.js's two helper cookies stay inside it too. ("__Host-" names, Auth.js's default over
    // HTTPS, must have path "/", so "__Secure-" is used instead.) Without a prefix Auth.js's defaults, as before.
    ...(BASE_PATH
      ? {
          csrfToken: { name: `${secure ? "__Secure-" : ""}authjs.csrf-token`, options: { httpOnly: true, sameSite: "lax" as const, path: COOKIE_PATH, secure } },
          callbackUrl: { name: `${secure ? "__Secure-" : ""}authjs.callback-url`, options: { httpOnly: true, sameSite: "lax" as const, path: COOKIE_PATH, secure } },
        }
      : {}),
  },
  providers: [],
  callbacks: {
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = Boolean(auth?.user);
      // The in-app path. When AUTH_URL is set, Auth.js rebuilds the request and the address prefix stays in
      // nextUrl.pathname ("/setu/login"); without AUTH_URL Next has already taken it off ("/login"). Both work.
      const pathname = stripBase(nextUrl.pathname);
      if (PUBLIC_PATHS.has(pathname)) return true;
      // The creator's product-selection and content-upload pages (each guarded by its own token) and the scheduler endpoints under /api/cron (each guarded by CRON_SECRET).
      if (pathname.startsWith("/select/") || pathname.startsWith("/upload/") || pathname.startsWith("/api/cron/")) return true;
      if (pathname === "/login") {
        if (isLoggedIn) return Response.redirect(new URL(withBase("/today"), nextUrl.origin));
        return true;
      }
      if (isLoggedIn || !BASE_PATH) return isLoggedIn;
      // Signed out, under an address prefix: send the person to the sign-in page ourselves. Auth.js's own
      // redirect (for "return false") loses the prefix when AUTH_URL is set. nextUrl.href is the full address
      // the person asked for, prefix included either way, so they come back to it after signing in.
      const signIn = new URL(withBase("/login"), nextUrl.origin);
      signIn.searchParams.set("callbackUrl", nextUrl.href);
      return Response.redirect(signIn);
    },
    // Under a prefix, where to go after signing in: only pages of this portal. Auth.js's default would send a
    // foreign or unknown address to the bare host (the ERP's address on the droplet). Without a prefix Auth.js's
    // default, as before.
    ...(BASE_PATH
      ? {
          redirect({ url, baseUrl }: { url: string; baseUrl: string }) {
            if (url.startsWith("/") && !url.startsWith("//")) return `${baseUrl}${withBase(url)}`;
            try {
              const target = new URL(url);
              if (target.origin === baseUrl && (target.pathname === BASE_PATH || target.pathname.startsWith(`${BASE_PATH}/`))) return url;
            } catch {
              // Not an address: fall through to the home page.
            }
            return `${baseUrl}${withBase("/today")}`;
          },
        }
      : {}),
    session({ session, token }) {
      if (token.sub) session.user.id = token.sub;
      return session;
    },
  },
} satisfies NextAuthConfig;
