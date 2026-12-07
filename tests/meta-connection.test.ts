/**
 * "Connect Instagram with Facebook" (7 Dec 2026): the sealed one-hour cookie that holds the Page token, the OAuth
 * state check, the Page choice and the permission list. Pure functions only; every value here is made up.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  grantedPermissions,
  newOAuthState,
  openConnection,
  pickPage,
  sealConnection,
  stateMatches,
  type ConnectionPayload,
} from "@/lib/meta-connection-crypto";

const SECRET = "test-secret-that-is-long-enough-1234567890";
const NOW = 1_800_000_000_000;

function payload(overrides: Partial<ConnectionPayload> = {}): ConnectionPayload {
  return {
    v: 1,
    token: "FAKE-PAGE-TOKEN-not-real-0000000000",
    igUserId: "17840000000000001",
    igUsername: "fake_brand_account",
    pageName: "Fake Brand Page",
    permissions: [{ name: "instagram_basic", status: "granted" }],
    note: null,
    userId: "user-1",
    expiresAt: NOW + 3_600_000,
    ...overrides,
  };
}

test("a sealed connection opens again for the same user, and the token is not readable in the cookie", () => {
  const sealed = sealConnection(payload(), SECRET);
  assert.ok(sealed.startsWith("v1."));
  assert.ok(!sealed.includes("FAKE-PAGE-TOKEN"), "the token must not appear in the cookie value");
  assert.ok(!Buffer.from(sealed.split(".")[3] ?? "", "base64url").toString("utf8").includes("FAKE-PAGE-TOKEN"));
  assert.deepEqual(openConnection(sealed, SECRET, "user-1", NOW), payload());
  assert.notEqual(sealConnection(payload(), SECRET), sealed, "a fresh IV each time");
});

test("a changed, foreign, expired or other user's cookie is refused", () => {
  const sealed = sealConnection(payload(), SECRET);
  const [, iv, tag, body] = sealed.split(".");
  const flip = (part: string) => {
    const bytes = Buffer.from(part, "base64url");
    bytes[0] ^= 1;
    return bytes.toString("base64url");
  };
  assert.equal(openConnection(`v1.${iv}.${tag}.${flip(body)}`, SECRET, "user-1", NOW), null, "changed ciphertext");
  assert.equal(openConnection(`v1.${iv}.${flip(tag)}.${body}`, SECRET, "user-1", NOW), null, "changed tag");
  assert.equal(openConnection(`v1.${flip(iv)}.${tag}.${body}`, SECRET, "user-1", NOW), null, "changed IV");
  assert.equal(openConnection(sealed, "another-secret-that-is-long-enough-000", "user-1", NOW), null, "another key");
  assert.equal(openConnection(sealed, SECRET, "user-2", NOW), null, "another user");
  assert.equal(openConnection(sealed, SECRET, "user-1", NOW + 3_600_000), null, "expired");
  assert.equal(openConnection("", SECRET, "user-1", NOW), null);
  assert.equal(openConnection("v1.abc", SECRET, "user-1", NOW), null);
  assert.equal(openConnection("not a cookie", SECRET, "user-1", NOW), null);
  assert.equal(openConnection(sealed, "", "user-1", NOW), null, "no secret set");
});

test("sealing refuses a missing or short secret", () => {
  assert.throws(() => sealConnection(payload(), ""));
  assert.throws(() => sealConnection(payload(), "short"));
});

test("the OAuth state must match exactly", () => {
  const state = newOAuthState();
  assert.ok(state.length >= 40);
  assert.notEqual(newOAuthState(), state);
  assert.equal(stateMatches(state, state), true);
  assert.equal(stateMatches(state, `${state}x`), false);
  assert.equal(stateMatches(state, state.slice(0, -1)), false);
  assert.equal(stateMatches(state, null), false);
  assert.equal(stateMatches(undefined, state), false);
  assert.equal(stateMatches("", ""), false, "an empty cookie never matches");
  assert.equal(stateMatches("short", "short"), false, "only a real state value counts");
});

test("the Page is chosen by IG_BUSINESS_ID, else the first with Instagram (and says so)", () => {
  const pages = [
    { name: "No IG", access_token: "FAKE-A" },
    { name: "Brand One", access_token: "FAKE-B", instagram_business_account: { id: "111", username: "one" } },
    { name: "Brand Two", access_token: "FAKE-C", instagram_business_account: { id: "222", username: "two" } },
  ];
  assert.deepEqual(pickPage(pages, "222"), { token: "FAKE-C", igUserId: "222", igUsername: "two", pageName: "Brand Two", note: null });
  const first = pickPage(pages, null);
  assert.ok(!("error" in first));
  assert.equal(first.igUserId, "111");
  assert.match(first.note ?? "", /2 Pages/);
  assert.ok("error" in pickPage(pages, "999"));
  assert.ok("error" in pickPage([{ name: "No IG", access_token: "FAKE-A" }], null));
  assert.equal((pickPage([pages[1]], null) as { note: string | null }).note, null, "one Page needs no note");
});

test("only permission names and status are kept", () => {
  assert.deepEqual(
    grantedPermissions([{ permission: "instagram_basic", status: "granted", extra: "x" }, { permission: "pages_show_list", status: "declined" }, { nope: 1 }, null]),
    [
      { name: "instagram_basic", status: "granted" },
      { name: "pages_show_list", status: "declined" },
    ],
  );
  assert.deepEqual(grantedPermissions("nonsense"), []);
});
