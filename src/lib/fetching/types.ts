import type { DataSource, Platform } from "@prisma/client";
import type { MarketplaceFilters } from "@/lib/marketplace-filters";

/**
 * What a campaign is looking for. `input` carries the raw payload for the
 * adapters that have no remote API: CSV text for "csv", one profile URL per
 * line for "manual".
 */
export type Brief = {
  nicheKeywords?: string[];
  negativeKeywords?: string[];
  platforms?: Platform[];
  limit?: number;
  input?: string;
  /** For sources with a daily quota: units this run may still spend. Undefined means no cap. */
  quotaBudget?: number;
  /** Instagram Creator Marketplace only: the filters sent to Meta, kept on the run so every slice sends the same ones. */
  marketplace?: MarketplaceFilters;
};

/**
 * One public post or video as the platform showed it. `views`, `likes` and
 * `comments` are the running totals at the time of the look, and null when the
 * platform did not report them (hidden likes, no view count on a photo).
 */
export type PublicPost = {
  /** Instagram shortcode or YouTube video id. */
  externalId: string;
  url: string;
  kind: "image" | "video" | "carousel" | null;
  postedAt: Date;
  views: number | null;
  likes: number | null;
  comments: number | null;
  /** The caption, when the source gives it (the post finder looks for the brand in it). */
  caption?: string | null;
};

export type ProfileData = {
  platform: Platform;
  handle: string;
  name: string | null;
  email: string | null;
  location: string | null;
  followers: number | null;
  engagementRate: number | null;
  bio: string | null;
  website: string | null;
  /** Country as reported by the platform, when it reports one. */
  country: string | null;
  lastPostAt: Date | null;
  lastPostUrl: string | null;
  /** Recent captions or video titles, newest first. */
  recentCaptions: string[];
  /** The latest public posts with their numbers, newest first. Empty when nothing was fetched. */
  recentPosts: PublicPost[];
  /** Why stats are missing, e.g. "Not a professional account". */
  fetchNote: string | null;
  /** When the data was fetched from the platform; null when nothing was fetched. */
  fetchedAt: Date | null;
  source: DataSource;
};

export type Candidate = ProfileData;

/** How a discovery ended. Mirrors the RunStatus values a DiscoveryRun can finish with. */
export type DiscoveryStatus = "completed" | "stopped_quota" | "not_configured" | "failed";

/** What the live service answered, step by step. Shape differs per source; stored on the run as JSON. */
type DiscoveryReport = Record<string, unknown>;

export type DiscoveryResult = {
  candidates: Candidate[];
  status: DiscoveryStatus;
  /** YouTube quota units, or number of Meta API calls. */
  quotaUsed: number;
  /** Results the adapter dropped itself, e.g. for matching a negative keyword. */
  skipped: number;
  /** Plain-language account of anything that cut the run short. */
  note: string | null;
  report?: DiscoveryReport;
};

/**
 * One slice of a resumable discovery. `cursor` is opaque to everyone but the
 * adapter; `done` means there is nothing left to fetch. A slice is sized to
 * finish well inside a 10-second request.
 */
export type DiscoveryStep = DiscoveryResult & {
  cursor: Record<string, unknown> | null;
  done: boolean;
};

/** The one interface every creator data source implements. */
export interface CreatorSource {
  readonly name: DataSource;
  fetchCandidates(brief: Brief): Promise<Candidate[]>;
  enrichProfile(platform: Platform, handle: string): Promise<ProfileData>;
  /**
   * Optional richer form of fetchCandidates for sources with quotas: it never
   * throws for an exhausted quota or missing key, it reports them.
   */
  discover?(brief: Brief): Promise<DiscoveryResult>;
  /** Optional resumable form: call with the previous cursor until `done`. */
  discoverStep?(brief: Brief, cursor: Record<string, unknown> | null): Promise<DiscoveryStep>;
}
