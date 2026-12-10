/**
 * Saved messages (10 Dec 2026): a message written for one creator turns back into a template, the checks before it is
 * stored, and which saved message opens first. Pure functions only; synthetic names and links.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSaved, SAVED_BODY_MAX, savedFor, toPlaceholders } from "@/lib/saved-messages";
import { fillTemplate } from "@/lib/template";

const fill = {
  name: "Jillian",
  handle: "jillian.em",
  sender: "Test Sender",
  product: "",
  brand: "My Whimsical Corner",
  selection_link: "https://setu.example/select/abc123",
  upload_link: "",
  amazon_link: "",
  campaign_products: "",
  store_link: "https://www.amazon.com/stores/example/page/1",
};

test("the creator's name, brand and links become placeholders again", () => {
  const written = "Hi Jillian! We love your style and think you'd be a lovely fit for My Whimsical Corner.\nPick a gift: https://setu.example/select/abc123\nOur store: https://www.amazon.com/stores/example/page/1";
  const saved = toPlaceholders(written, fill);
  assert.equal(saved, "Hi {name}! We love your style and think you'd be a lovely fit for {brand}.\nPick a gift: {selection_link}\nOur store: {store_link}");
  // Filled in for the next creator, it reads right.
  assert.equal(
    fillTemplate(saved, { ...fill, name: "Maya", selection_link: "https://setu.example/select/xyz", platform: "Instagram" }),
    "Hi Maya! We love your style and think you'd be a lovely fit for My Whimsical Corner.\nPick a gift: https://setu.example/select/xyz\nOur store: https://www.amazon.com/stores/example/page/1",
  );
});

test("names are matched as whole words, and very short values are left as typed", () => {
  assert.equal(toPlaceholders("Ann, your annual Annie post", { name: "Ann" }), "{name}, your annual Annie post");
  assert.equal(toPlaceholders("Jo, hello", { name: "Jo" }), "Jo, hello");
  assert.equal(toPlaceholders("@jillian.em on Instagram", { handle: "jillian.em" }), "@{handle} on Instagram");
});

test("empty values change nothing, and the platform word stays as written", () => {
  assert.equal(toPlaceholders("Saw your Instagram, loved it", { ...fill, upload_link: "" }), "Saw your Instagram, loved it");
});

test("a saved message needs a name and a message, within limits", () => {
  assert.deepEqual(checkSaved({ name: "  My   first  ", body: " Hi {name}\r\n " }), { ok: true, name: "My first", body: "Hi {name}" });
  assert.equal(checkSaved({ name: "", body: "x" }).ok, false);
  assert.equal(checkSaved({ name: "x", body: "   " }).ok, false);
  assert.equal(checkSaved({ name: "x", body: "a".repeat(SAVED_BODY_MAX + 1) }).ok, false);
});

test("the newest saved message for the kind of message and channel opens first", () => {
  const saved = [
    { id: "b", purpose: "first", channel: "email" },
    { id: "a", purpose: "first", channel: "dm" },
    { id: "c", purpose: "first", channel: "dm" },
  ];
  assert.equal(savedFor(saved, "first", "dm")?.id, "a");
  assert.equal(savedFor(saved, "first", "email")?.id, "b");
  assert.equal(savedFor(saved, "followup", "dm"), undefined);
  assert.equal(savedFor(saved, "first", "amazon"), undefined);
});
