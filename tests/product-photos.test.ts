/**
 * ERP family photos (8 Dec 2026): a photo the ERP sends for several different prints never replaces a print's own.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { photosSharedAcrossPrints } from "@/lib/products";

const row = (colour: string | null, image_url: string | null, image_urls: string[] | null = null, brand = "ridhi") => ({ brand, colour, image_url, image_urls });
const A = "https://m.media-amazon.com/images/I/aaa.jpg";
const B = "https://m.media-amazon.com/images/I/bbb.jpg";

test("a main photo sent for two different prints is a family photo", () => {
  const shared = photosSharedAcrossPrints([row("Sea Green", A), row("Red Garnet", A), row("Basil Green", B)]);
  assert.ok([...shared].some((key) => key.endsWith("aaa.jpg")));
  assert.ok(![...shared].some((key) => key.endsWith("bbb.jpg")));
});

test("the same print in several sizes, or a parent row without a print, is not a family photo", () => {
  const shared = photosSharedAcrossPrints([row("Sea Green", A), row("sea green ", A), row(null, A), row("", A)]);
  assert.equal(shared.size, 0);
});

test("the same photo in two brands is counted per brand", () => {
  const shared = photosSharedAcrossPrints([row("Sea Green", A, null, "ridhi"), row("Red Garnet", A, null, "cotton-print-club")]);
  assert.equal(shared.size, 0);
});

test("an identical list of extra photos sent for different prints is a family list", () => {
  const shared = photosSharedAcrossPrints([row("Sea Green", null, [A, B]), row("Red Garnet", null, [A, B])]);
  assert.equal(shared.size, 1);
});
