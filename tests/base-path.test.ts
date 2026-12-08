/**
 * Address prefix (/setu on the company droplet, none on Netlify): the helpers, the caller-address rules, and a scan
 * of the source that fails when someone adds a hand-written root address that would miss the prefix.
 *
 *   pnpm test
 *
 * Fine without withBase (Next adds the prefix itself): <Link href="/...">, redirect("/...") and router.push("/...")
 * from next/navigation, revalidatePath("/..."). NOT fine: <a href="/...">, <form action="/...">, fetch("/..."),
 * window.location = "/...", a Location: "/..." header, CSS url(/...), serviceWorker.register("/..."),
 * manifest: "/...", new URL("/...", ...) and cookie path: "/". Wrap those in withBase() (or use COOKIE_PATH).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------------------------------------------
// Helpers, in both modes. `pnpm test` runs without a prefix (Netlify); the /setu mode runs in a child process,
// because the prefix is read once when the module loads (as in the built app).

const PROBE = `
import { BASE_PATH, COOKIE_PATH, stripBase, withBase, withPrefix } from "@/lib/base-path";
import { addressFrom } from "@/lib/client-ip";
const h = (o) => new Headers(o);
console.log(JSON.stringify({
  BASE_PATH, COOKIE_PATH,
  withBase: ["/today", "/", "/api/meta", "https://x.example/a", "#top", "?q=1", "//evil.example", "/setu/today", "/setup"].map(withBase),
  stripBase: ["/setu/login", "/setu", "/login", "/setup/x"].map(stripBase),
  withPrefix: ["https://h.example", "https://h.example/setu", "https://h.example/foo-setu", ""].map(withPrefix),
  ip: [
    addressFrom(h({ "x-nf-client-connection-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2, 3.3.3.3", "x-real-ip": "4.4.4.4" }), { netlifyHeader: true }),
    addressFrom(h({ "x-nf-client-connection-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2, 3.3.3.3", "x-real-ip": "4.4.4.4" }), { netlifyHeader: false }),
    addressFrom(h({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" }), { netlifyHeader: true }),
    addressFrom(h({}), { netlifyHeader: true }),
  ],
}));
`;

function probe(basePath: string | undefined) {
  const env = { ...process.env };
  if (basePath === undefined) delete env.NEXT_PUBLIC_BASE_PATH;
  else env.NEXT_PUBLIC_BASE_PATH = basePath;
  const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", PROBE], { cwd: ROOT, env, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

test("without a prefix (Netlify) every helper leaves addresses exactly as before", () => {
  const result = probe(undefined);
  assert.equal(result.BASE_PATH, "");
  assert.equal(result.COOKIE_PATH, "/");
  assert.deepEqual(result.withBase, ["/today", "/", "/api/meta", "https://x.example/a", "#top", "?q=1", "//evil.example", "/setu/today", "/setup"]);
  assert.deepEqual(result.stripBase, ["/setu/login", "/setu", "/login", "/setup/x"]);
  assert.deepEqual(result.withPrefix, ["https://h.example", "https://h.example/setu", "https://h.example/foo-setu", ""]);
  // The old orders: rate limits trust Netlify's header, then the first x-forwarded-for entry; the sign-in lockout the first entry.
  assert.deepEqual(result.ip, ["1.1.1.1", "2.2.2.2", "2.2.2.2", "unknown"]);
});

test("with /setu (droplet) in-app paths get the prefix once, and a visitor cannot pick their own address", () => {
  const result = probe("/setu");
  assert.equal(result.BASE_PATH, "/setu");
  assert.equal(result.COOKIE_PATH, "/setu");
  assert.deepEqual(result.withBase, ["/setu/today", "/setu/", "/setu/api/meta", "https://x.example/a", "#top", "?q=1", "//evil.example", "/setu/today", "/setu/setup"]);
  assert.deepEqual(result.stripBase, ["/login", "/", "/login", "/setup/x"]);
  assert.deepEqual(result.withPrefix, ["https://h.example/setu", "https://h.example/setu", "https://h.example/foo-setu/setu", "/setu"]);
  // nginx's X-Real-IP first, then the LAST x-forwarded-for entry; Netlify's header is ignored.
  assert.deepEqual(result.ip, ["4.4.4.4", "4.4.4.4", "3.3.3.3", "unknown"]);
});

// ---------------------------------------------------------------------------------------------------------------
// Source scan.

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name)) found.push(full);
  }
  return found;
}

/** The text of the opening tag that starts at `start` (up to its closing ">", skipping any ">" inside {...}). */
function openingTag(text: string, start: number): string {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === ">" && depth === 0) return text.slice(start, index + 1);
  }
  return text.slice(start);
}

/** A root address written by hand: "/x", '/x', `/x` (not "//", which is protocol-relative). */
const ROOT_LITERAL = String.raw`["'\x60]\/(?!\/)`;

const LINE_RULES: { name: string; pattern: RegExp }[] = [
  { name: "fetch to a root address", pattern: new RegExp(String.raw`\bfetch\(\s*` + ROOT_LITERAL) },
  { name: "service worker at a root address", pattern: new RegExp(String.raw`serviceWorker\.register\(\s*` + ROOT_LITERAL) },
  { name: "CSS url(/...)", pattern: /url\(\s*["']?\/(?!\/)/ },
  { name: "Location header with a root address", pattern: new RegExp(String.raw`\bLocation["']?\s*:\s*` + ROOT_LITERAL) },
  { name: "window.location set to a root address", pattern: new RegExp(String.raw`location(\.href)?\s*=\s*` + ROOT_LITERAL) },
  { name: "location.assign/replace to a root address", pattern: new RegExp(String.raw`location\.(assign|replace)\(\s*` + ROOT_LITERAL) },
  { name: "window.open of a root address", pattern: new RegExp(String.raw`window\.open\(\s*` + ROOT_LITERAL) },
  { name: "manifest at a root address", pattern: new RegExp(String.raw`\bmanifest\s*:\s*` + ROOT_LITERAL) },
  { name: "new URL of a root address (drops the prefix)", pattern: new RegExp(String.raw`new URL\(\s*` + ROOT_LITERAL) },
  { name: "cookie path \"/\" (use COOKIE_PATH)", pattern: /\bpath\s*:\s*["']\/["']/ },
  { name: "cookie path under /api (wrap it in withBase)", pattern: /cookieOptions\([^)]*,\s*["'`]\/(?!\/)/ },
  { name: "document.cookie with path=/ (use COOKIE_PATH)", pattern: /\bpath=\/(?=[;`"'\s]|$)/ },
];

// Lines checked by hand and allowed. Keep this short; each entry says why.
const ALLOWED: { file: string; includes: string; why: string }[] = [];

test("no hand-written root address that would miss the /setu prefix", () => {
  const problems: string[] = [];
  for (const file of sourceFiles(path.join(ROOT, "src"))) {
    const relative = path.relative(ROOT, file).replace(/\\/g, "/");
    if (relative === "src/lib/base-path.ts") continue;
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    const allowed = (line: string) => ALLOWED.some((entry) => entry.file === relative && line.includes(entry.includes));
    const lineOf = (index: number) => text.slice(0, index).split("\n").length;

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      for (const rule of LINE_RULES) {
        if (rule.pattern.test(line) && !allowed(line)) problems.push(`${relative}:${index + 1} ${rule.name}: ${trimmed}`);
      }
    });

    // Plain <a href> and <form action> (not <Link>, which adds the prefix itself).
    for (const match of text.matchAll(/<(a|form)\b/g)) {
      const tag = openingTag(text, match.index!);
      const attribute = match[1] === "a" ? "href" : "action";
      const literal = new RegExp(String.raw`\b${attribute}=\{?\s*` + ROOT_LITERAL).exec(tag);
      if (literal && !allowed(tag)) problems.push(`${relative}:${lineOf(match.index! + literal.index)} <${match[1]} ${attribute}> with a root address (use withBase or <Link>)`);
      // A plain GET form with a worked-out address (a Server Action form never has method="get").
      if (match[1] === "form" && /\bmethod="get"/.test(tag) && /\baction=\{(?!\s*withBase\()/.test(tag) && !allowed(tag)) {
        problems.push(`${relative}:${lineOf(match.index!)} <form method="get" action={...}> without withBase`);
      }
    }
  }
  assert.deepEqual(problems, [], `Root addresses that miss the /setu prefix:\n${problems.join("\n")}`);
});

test("the web app manifest uses addresses relative to itself, so it works at / and at /setu/", () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "public/manifest.webmanifest"), "utf8"));
  const addresses = [manifest.start_url, manifest.scope, manifest.share_target?.action, ...manifest.icons.map((icon: { src: string }) => icon.src)];
  for (const address of addresses) assert.ok(typeof address === "string" && !address.startsWith("/"), `manifest address "${address}" must not start with "/"`);
});

test("the session cookie and Auth.js know about the prefix", () => {
  const config = readFileSync(path.join(ROOT, "src/auth.config.ts"), "utf8");
  assert.match(config, /BASE_PATH \? \{ basePath: "\/api\/auth" \}/);
  assert.match(config, /path: COOKIE_PATH/);
  assert.match(config, /signIn: withBase\("\/login"\)/);
});
