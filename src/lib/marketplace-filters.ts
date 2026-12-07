import { z } from "zod";

/**
 * Search filters for Meta's Instagram Creator Marketplace
 * (GET /{ig-user-id}/creator_marketplace_creators). Safe to import in the
 * browser: no secrets, no database.
 *
 * Parameter names and allowed values are the ones in Meta's Creator Marketplace
 * documentation and Meta's own SDK spec (checked Dec 2026):
 *   - list parameters are sent as JSON arrays with double quotes, e.g. creator_countries=["IN"];
 *   - follower bounds take fixed preset values only, and the minimum must be below the maximum;
 *   - at most 5 interests (more is Meta's error 100);
 *   - "username" cannot be combined with any other filter and "similar_to_creators"
 *     not with "query", so neither is offered here (a single creator is looked up by
 *     username separately, for the details view).
 * reels_interaction_rate is left out on purpose: its input format is not documented.
 */

export const INTERESTS = [
  ["ANIMALS_AND_PETS", "Animals and pets"],
  ["BEAUTY", "Beauty"],
  ["BOOKS_AND_LITERATURE", "Books and literature"],
  ["BUSINESS_FINANCE_AND_ECONOMICS", "Business, finance and economics"],
  ["EDUCATION_AND_LEARNING", "Education and learning"],
  ["FASHION", "Fashion"],
  ["FITNESS_AND_WORKOUTS", "Fitness and workouts"],
  ["FOOD_AND_DRINK", "Food and drink"],
  ["GAMES_PUZZLES_AND_PLAY", "Games, puzzles and play"],
  ["HISTORY_AND_PHILOSOPHY", "History and philosophy"],
  ["HOLIDAYS_AND_CELEBRATIONS", "Holidays and celebrations"],
  ["HOME_AND_GARDEN", "Home and garden"],
  ["MUSIC_AND_AUDIO", "Music and audio"],
  ["PERFORMING_ARTS", "Performing arts"],
  ["SCIENCE_AND_TECH", "Science and tech"],
  ["SPORTS", "Sports"],
  ["TRAVEL_AND_LEISURE_ACTIVITIES", "Travel and leisure"],
  ["TV_AND_MOVIES", "TV and movies"],
  ["VEHICLES_AND_TRANSPORTATION", "Vehicles and transport"],
  ["VISUAL_ARTS_ARCHITECTURE_AND_CRAFTS", "Visual arts, architecture and crafts"],
] as const;
export type Interest = (typeof INTERESTS)[number][0];
const INTEREST_VALUES = INTERESTS.map(([value]) => value) as [Interest, ...Interest[]];
export const INTEREST_LABELS = Object.fromEntries(INTERESTS) as Record<Interest, string>;
export const MAX_INTERESTS = 5;
/** At most this many searched creators go to the Review queue in one click (one Meta call or more each for their details). */
export const MAX_PICK = 25;

export const MIN_FOLLOWER_PRESETS = [0, 10_000, 25_000, 50_000, 75_000, 100_000, 250_000, 1_000_000] as const;
export const MAX_FOLLOWER_PRESETS = [10_000, 25_000, 50_000, 75_000, 100_000, 250_000, 1_000_000] as const;

export const AGE_BUCKETS = [
  ["18_to_24", "18 to 24"],
  ["25_to_34", "25 to 34"],
  ["35_to_44", "35 to 44"],
  ["45_to_54", "45 to 54"],
  ["55_to_64", "55 to 64"],
  ["65_and_above", "65 and above"],
] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number][0];
const AGE_VALUES = AGE_BUCKETS.map(([value]) => value) as [AgeBucket, ...AgeBucket[]];
export const AGE_LABELS = Object.fromEntries(AGE_BUCKETS) as Record<AgeBucket, string>;

export const GENDERS = [
  ["female", "Women"],
  ["male", "Men"],
] as const;
export type Gender = (typeof GENDERS)[number][0];

/** Languages Meta accepts for creator_language (ISO 639-1). */
export const LANGUAGES = ["ar", "as", "bn", "de", "en", "es", "fr", "gu", "hi", "id", "ja", "kn", "ko", "ml", "mr", "nl", "or", "pa", "pt", "ta", "te", "tr", "ur", "zh"] as const;
export type Language = (typeof LANGUAGES)[number];

const MAX_COUNTRIES = 10;
const MAX_LANGUAGES = 10;
const MAX_QUERY = 100;

const country = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, "Countries must be two-letter codes, like IN or US.");
const unique = <T>(list: T[]) => [...new Set(list)];

const schema = z
  .object({
    query: z.string().trim().max(MAX_QUERY, `Keywords can be at most ${MAX_QUERY} characters.`).default(""),
    interests: z.array(z.enum(INTEREST_VALUES)).max(MAX_INTERESTS, `Choose at most ${MAX_INTERESTS} interests.`).default([]).transform(unique),
    minFollowers: z
      .number()
      .refine((value) => (MIN_FOLLOWER_PRESETS as readonly number[]).includes(value), "Pick a follower number from the list.")
      .nullable()
      .default(null),
    maxFollowers: z
      .number()
      .refine((value) => (MAX_FOLLOWER_PRESETS as readonly number[]).includes(value), "Pick a follower number from the list.")
      .nullable()
      .default(null),
    creatorCountries: z.array(country).max(MAX_COUNTRIES, `Choose at most ${MAX_COUNTRIES} creator countries.`).default([]).transform(unique),
    creatorGender: z.array(z.enum(["female", "male"])).default([]).transform(unique),
    creatorAgeBuckets: z.array(z.enum(AGE_VALUES)).default([]).transform(unique),
    creatorLanguages: z.array(z.enum(LANGUAGES)).max(MAX_LANGUAGES, `Choose at most ${MAX_LANGUAGES} languages.`).default([]).transform(unique),
    audienceCountries: z.array(country).max(MAX_COUNTRIES, `Choose at most ${MAX_COUNTRIES} audience countries.`).default([]).transform(unique),
    audienceAgeBuckets: z.array(z.enum(AGE_VALUES)).default([]).transform(unique),
    audienceGender: z.array(z.enum(["female", "male"])).default([]).transform(unique),
    verifiedOnly: z.boolean().default(false),
    hasContactEmail: z.boolean().default(false),
  })
  .refine((filters) => filters.minFollowers === null || filters.maxFollowers === null || filters.minFollowers < filters.maxFollowers, {
    message: "The follower minimum must be below the maximum.",
    path: ["maxFollowers"],
  });

export type MarketplaceFilters = z.output<typeof schema>;

export function emptyMarketplaceFilters(): MarketplaceFilters {
  return {
    query: "",
    interests: [],
    minFollowers: null,
    maxFollowers: null,
    creatorCountries: [],
    creatorGender: [],
    creatorAgeBuckets: [],
    creatorLanguages: [],
    audienceCountries: [],
    audienceAgeBuckets: [],
    audienceGender: [],
    verifiedOnly: false,
    hasContactEmail: false,
  };
}

/** Checks filters from the browser or the database. A plain-English error for the first problem. */
export function parseMarketplaceFilters(input: unknown): { ok: true; filters: MarketplaceFilters } | { ok: false; error: string } {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Those filters are not valid." };
  return { ok: true, filters: parsed.data };
}

/** True when at least one filter is set. */
export function hasMarketplaceFilters(filters: MarketplaceFilters): boolean {
  return Object.keys(toMetaParams(filters)).length > 0;
}

/**
 * The query parameters for Meta: lists as JSON arrays with double quotes,
 * numbers and true as plain text. Empty filters are left out; true/false
 * filters are only sent when switched on.
 */
export function toMetaParams(filters: MarketplaceFilters): Record<string, string> {
  const params: Record<string, string> = {};
  const list = (name: string, values: readonly string[]) => {
    if (values.length > 0) params[name] = JSON.stringify(values);
  };
  if (filters.query) params.query = filters.query;
  list("creator_interests", filters.interests);
  if (filters.minFollowers !== null) params.creator_min_followers = String(filters.minFollowers);
  if (filters.maxFollowers !== null) params.creator_max_followers = String(filters.maxFollowers);
  list("creator_countries", filters.creatorCountries);
  list("creator_gender", filters.creatorGender);
  list("creator_age_bucket", filters.creatorAgeBuckets);
  list("creator_language", filters.creatorLanguages);
  list("major_audience_countries", filters.audienceCountries);
  list("major_audience_age_bucket", filters.audienceAgeBuckets);
  list("major_audience_gender", filters.audienceGender);
  if (filters.verifiedOnly) params.verified_account = "true";
  if (filters.hasContactEmail) params.has_public_contact_email = "true";
  return params;
}

export function followersLabel(value: number): string {
  if (value >= 1_000_000) return `${value / 1_000_000}M`;
  if (value >= 1_000) return `${value / 1_000}k`;
  return String(value);
}

const genderWords = (values: readonly Gender[]) => values.map((value) => (value === "female" ? "women" : "men")).join(" and ");
const ages = (values: readonly AgeBucket[]) => values.map((value) => AGE_LABELS[value]).join(", ");

/** One plain line, e.g. "Home and garden; keywords "block print"; 10k to 100k followers; audience in IN". */
export function describeMarketplaceFilters(filters: MarketplaceFilters): string {
  const parts: string[] = [];
  if (filters.interests.length > 0) parts.push(filters.interests.map((value) => INTEREST_LABELS[value]).join(", "));
  if (filters.query) parts.push(`keywords "${filters.query}"`);
  if (filters.minFollowers !== null || filters.maxFollowers !== null) {
    if (filters.maxFollowers === null) parts.push(`${followersLabel(filters.minFollowers ?? 0)}+ followers`);
    else parts.push(`${followersLabel(filters.minFollowers ?? 0)} to ${followersLabel(filters.maxFollowers)} followers`);
  }
  const creator: string[] = [];
  if (filters.creatorCountries.length > 0) creator.push(`in ${filters.creatorCountries.join(", ")}`);
  if (filters.creatorGender.length > 0) creator.push(genderWords(filters.creatorGender));
  if (filters.creatorAgeBuckets.length > 0) creator.push(`aged ${ages(filters.creatorAgeBuckets)}`);
  if (filters.creatorLanguages.length > 0) creator.push(`speaking ${filters.creatorLanguages.join(", ")}`);
  if (creator.length > 0) parts.push(`creators ${creator.join(", ")}`);
  const audience: string[] = [];
  if (filters.audienceCountries.length > 0) audience.push(`in ${filters.audienceCountries.join(", ")}`);
  if (filters.audienceGender.length > 0) audience.push(`mostly ${genderWords(filters.audienceGender)}`);
  if (filters.audienceAgeBuckets.length > 0) audience.push(`aged ${ages(filters.audienceAgeBuckets)}`);
  if (audience.length > 0) parts.push(`audience ${audience.join(", ")}`);
  if (filters.verifiedOnly) parts.push("verified only");
  if (filters.hasContactEmail) parts.push("with a contact email");
  return parts.join("; ") || "No filters";
}
