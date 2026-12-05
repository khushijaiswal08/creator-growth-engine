// Messages open straight with the text and speak as the brand: no "Hi {name}", no teammate's name (5 Dec 2026).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_TEMPLATES, plainWording, wordingLeftovers } from "@/lib/default-templates";

test("Default templates have no greeting and no teammate's name", () => {
  for (const template of DEFAULT_TEMPLATES) {
    assert.deepEqual(wordingLeftovers(template.body), [], template.name);
    assert.equal(plainWording(template.body), template.body, `${template.name} is already plain`);
  }
});

test("plainWording turns the old wording into the new one", () => {
  const old = (lines: string[]) => lines.join("\n");
  assert.equal(
    plainWording(old(["Hi {name},", "", "I'm {sender} from {brand}. We make hand block-printed home textiles.", "", "{sender}"])),
    "We're {brand}, and we make hand block-printed home textiles.",
  );
  assert.equal(
    plainWording(old(["Hi {name}! Thank you so much for creating with our {product}. Here:", "{upload_link}", "", "Thank you!", "{sender}, {brand}"])),
    "Thank you so much for creating with our {product}. Here:\n{upload_link}\n\nThank you!",
    "a greeting in front of a sentence goes, the sentence stays",
  );
  assert.equal(
    plainWording(old(["Hi {name},", "", "Just following up on my earlier note. If it's of interest, I'll take care of the rest.", "", "{sender}"])),
    "Just following up on our earlier note. If it's of interest, we'll take care of the rest.",
  );
  assert.equal(plainWording("Hey {name}, did you receive your order?"), "Did you receive your order?", "Hey works too and the first letter is a capital");
  assert.equal(plainWording("So glad you'd like to work with {brand}!"), "So glad you'd like to work with {brand}!", "plain text is left as it is");
});

test("wordingLeftovers names what still needs a person", () => {
  assert.deepEqual(wordingLeftovers("Thanks, {sender} here"), ["still names the teammate ({sender})"]);
  assert.deepEqual(wordingLeftovers("Hi there, lovely to meet you"), ["still starts with a greeting"]);
  assert.deepEqual(wordingLeftovers("Thanks! Aditi"), ["names a teammate"]);
});

test("The selection and upload pages do not greet the creator by name", () => {
  for (const file of ["src/app/select/[token]/page.tsx", "src/app/upload/[token]/page.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), />\s*Hi \{/, file);
  }
});
