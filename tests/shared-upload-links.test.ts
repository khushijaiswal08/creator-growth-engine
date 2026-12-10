/**
 * A brand's own photo and video upload links (10 Dec 2026, Yahika): Ridhi has them, the other brands keep Setu's
 * own upload, and the creator page shows the two buttons for Ridhi only.
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BRANDS } from "../src/lib/brands";
import { sharedUploadLinks } from "../src/lib/shared-upload-links";

test("Ridhi uses its own two Dropbox upload links; other brands keep Setu's upload", () => {
  const ridhi = sharedUploadLinks("ridhi");
  assert.ok(ridhi, "Ridhi has links");
  assert.match(ridhi.photos, /^https:\/\/www\.dropbox\.com\/request\//);
  assert.match(ridhi.videos, /^https:\/\/www\.dropbox\.com\/request\//);
  assert.notEqual(ridhi.photos, ridhi.videos);
  for (const brand of BRANDS.filter((candidate) => candidate.id !== "ridhi")) assert.equal(sharedUploadLinks(brand.id), null, brand.id);
  assert.equal(sharedUploadLinks("unknown"), null);
});

test("the creator's content page puts the brand's links before Setu's own Dropbox and upload form", () => {
  const page = readFileSync("src/app/upload/[token]/page.tsx", "utf8");
  const shared = page.indexOf("<SharedUploadButtons");
  assert.ok(shared > 0 && shared < page.indexOf("<DropboxButton") && shared < page.indexOf("<UploadForm"));
  assert.match(page, /sharedUploadLinks\(creator\.campaign\.brandId\)/);
});
