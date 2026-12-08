import type { NextConfig } from "next";

// Sent with every response. Netlify already redirects HTTP to HTTPS (netlify.toml); HSTS tells
// browsers to never try plain HTTP again.
const SECURITY_HEADERS = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

// The address prefix (see src/lib/base-path.ts). Not set on Netlify (the portal sits at the root); "/setu" on the
// company droplet (https://erp.ridhiblockprint.info/setu). Fixed at build time, so it must be set before `next build`.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
if (basePath && !/^\/[a-z0-9][a-z0-9-]*$/i.test(basePath)) {
  throw new Error(`NEXT_PUBLIC_BASE_PATH must be empty or look like "/setu" (one part, no slash at the end); got "${basePath}".`);
}

// A self-contained server folder (.next/standalone) for the droplet's Docker image only. The Docker build sets
// NEXT_OUTPUT_STANDALONE=1; Netlify's build does not, so its output is unchanged.
const standalone = process.env.NEXT_OUTPUT_STANDALONE === "1";

const nextConfig: NextConfig = {
  ...(basePath ? { basePath } : {}),
  ...(standalone ? { output: "standalone" as const } : {}),
  // The floating development badge sat on top of "Sign out" in the narrow sidebar.
  devIndicators: false,
  // Dates are formatted on the server and in the browser; both must use the team's zone, or a date near
  // midnight reads differently in each and React throws a hydration error. Not a secret.
  env: { APP_TIME_ZONE: process.env.APP_TIME_ZONE ?? "" },
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  experimental: {
    serverActions: {
      // CSV imports are posted through a Server Action.
      bodySizeLimit: "4mb",
    },
  },
};

export default nextConfig;
