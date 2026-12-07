// Instagram Creator Marketplace search filters: Meta's documented names and values (Dec 2026), checked before anything is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInsights } from "@/lib/fetching/adapters/creator-marketplace";
import { describeMarketplaceFilters, emptyMarketplaceFilters, hasMarketplaceFilters, INTERESTS, parseMarketplaceFilters, toMetaParams } from "@/lib/marketplace-filters";

const parse = (input: unknown) => {
  const result = parseMarketplaceFilters(input);
  if (!result.ok) throw new Error(result.error);
  return result.filters;
};

test("No filters: nothing is sent", () => {
  assert.deepEqual(parse({}), emptyMarketplaceFilters());
  assert.deepEqual(parse(undefined), emptyMarketplaceFilters());
  assert.deepEqual(toMetaParams(emptyMarketplaceFilters()), {});
  assert.equal(hasMarketplaceFilters(emptyMarketplaceFilters()), false);
  assert.equal(describeMarketplaceFilters(emptyMarketplaceFilters()), "No filters");
});

test("Every filter becomes Meta's parameter: lists as JSON arrays with double quotes, numbers and true as text", () => {
  const filters = parse({
    query: "  block print ",
    interests: ["HOME_AND_GARDEN", "FASHION", "HOME_AND_GARDEN"],
    minFollowers: 10_000,
    maxFollowers: 250_000,
    creatorCountries: ["in", "US"],
    creatorGender: ["female"],
    creatorAgeBuckets: ["25_to_34"],
    creatorLanguages: ["hi", "en"],
    audienceCountries: ["US"],
    audienceAgeBuckets: ["18_to_24", "65_and_above"],
    audienceGender: ["female"],
    verifiedOnly: true,
    hasContactEmail: true,
  });
  assert.deepEqual(toMetaParams(filters), {
    query: "block print",
    creator_interests: '["HOME_AND_GARDEN","FASHION"]',
    creator_min_followers: "10000",
    creator_max_followers: "250000",
    creator_countries: '["IN","US"]',
    creator_gender: '["female"]',
    creator_age_bucket: '["25_to_34"]',
    creator_language: '["hi","en"]',
    major_audience_countries: '["US"]',
    major_audience_age_bucket: '["18_to_24","65_and_above"]',
    major_audience_gender: '["female"]',
    verified_account: "true",
    has_public_contact_email: "true",
  });
  assert.equal(
    describeMarketplaceFilters(filters),
    'Home and garden, Fashion; keywords "block print"; 10k to 250k followers; creators in IN, US, women, aged 25 to 34, speaking hi, en; audience in US, mostly women, aged 18 to 24, 65 and above; verified only; with a contact email',
  );
});

test("Switches that are off are not sent, and a minimum alone reads as 'and up'", () => {
  const filters = parse({ minFollowers: 1_000_000, verifiedOnly: false, hasContactEmail: false });
  assert.deepEqual(toMetaParams(filters), { creator_min_followers: "1000000" });
  assert.equal(describeMarketplaceFilters(filters), "1M+ followers");
  assert.equal(describeMarketplaceFilters(parse({ maxFollowers: 25_000 })), "0 to 25k followers");
});

test("Meta's rules are checked before a search", () => {
  const error = (input: unknown) => {
    const result = parseMarketplaceFilters(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    return result.ok ? "" : result.error;
  };
  assert.match(error({ interests: INTERESTS.slice(0, 6).map(([value]) => value) }), /at most 5 interests/);
  assert.match(error({ interests: ["HOME_DECOR"] }), /./, "only Meta's 20 interests");
  assert.match(error({ minFollowers: 1_000 }), /follower number from the list/, "only Meta's presets");
  assert.match(error({ maxFollowers: 0 }), /follower number from the list/, "0 is a minimum only");
  assert.match(error({ minFollowers: 100_000, maxFollowers: 50_000 }), /minimum must be below the maximum/);
  assert.match(error({ minFollowers: 100_000, maxFollowers: 100_000 }), /minimum must be below the maximum/);
  assert.match(error({ creatorCountries: ["India"] }), /two-letter codes/);
  assert.match(error({ audienceAgeBuckets: ["18-24"] }), /./, "Meta's age values are 18_to_24 and so on");
  assert.match(error({ creatorLanguages: ["xx"] }), /./);
  assert.match(error({ creatorGender: ["unknown"] }), /./);
  assert.match(error({ query: "x".repeat(101) }), /at most 100 characters/);
  assert.match(error({ verifiedOnly: "yes" }), /./);
  assert.match(error("HOME_AND_GARDEN"), /./);
  // username and similar_to_creators are not offered: unknown keys are dropped, never sent.
  assert.deepEqual(toMetaParams(parse({ username: "someone", similar_to_creators: ["a"], reels_interaction_rate: 5 })), {});
});

test("Creator insights are read from Meta's documented shapes; anything else gives nothing", () => {
  assert.deepEqual(parseInsights({ data: [{ name: "total_followers", total_value: { value: 1200 } }, { name: "creator_reach", time_range: "this_month", values: [{ value: "340" }] }] }), [
    { name: "total_followers", value: 1200, timeRange: null },
    { name: "creator_reach", value: 340, timeRange: "this_month" },
  ]);
  assert.deepEqual(parseInsights([{ name: "creator_engaged_accounts", value: 55 }]), [{ name: "creator_engaged_accounts", value: 55, timeRange: null }]);
  // Facebook numbers are never mixed in.
  assert.deepEqual(parseInsights({ data: [{ name: "total_followers", platform: "facebook", total_value: { value: 9 } }] }), []);
  assert.deepEqual(parseInsights({ data: [{ name: "creator_reach", total_value: { value: -1 } }] }), [{ name: "creator_reach", value: null, timeRange: null }]);
  for (const odd of [null, "x", 5, { data: "x" }, { data: [null, 3, { value: 4 }] }]) assert.deepEqual(parseInsights(odd), []);
});
