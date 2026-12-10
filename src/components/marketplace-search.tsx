"use client";

import { BadgeCheck, ExternalLink, Loader2, Search, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
  addMarketplaceCreatorsToReviewAction,
  creatorInsightsAction,
  searchMarketplaceAction,
  type RowStatus,
  type SearchAccount,
  type SearchRow,
} from "@/actions/marketplace-search";
import { NativeSelect } from "@/components/native-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { MarketplaceSearchOptions } from "@/lib/marketplace-options";
import type { CreatorInsights } from "@/lib/fetching/adapters/creator-marketplace";
import {
  AGE_BUCKETS,
  emptyMarketplaceFilters,
  followersLabel,
  GENDERS,
  INTERESTS,
  MAX_FOLLOWER_PRESETS,
  MAX_INTERESTS,
  MAX_PICK,
  MIN_FOLLOWER_PRESETS,
  type AgeBucket,
  type Gender,
  type Interest,
  type Language,
  type MarketplaceFilters,
} from "@/lib/marketplace-filters";

const STATUS_TEXT: Record<RowStatus, string> = {
  new: "New",
  in_portal: "Already in your campaigns",
  in_campaign: "Already in this campaign",
  do_not_contact: "Do not contact",
};

const PERIOD_TEXT: Record<string, string> = { this_week: "this week", last_14_days: "the last 14 days", this_month: "this month" };

const toggle = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
const number = (value: number | null) => (value === null ? "Not returned by Meta" : value.toLocaleString("en-IN"));

function Group({ title, help, children }: { title: string; help: string; children: React.ReactNode }) {
  return (
    <fieldset className="grid content-start gap-2 rounded-xl border p-3">
      <legend className="px-1 text-sm font-semibold">{title}</legend>
      <p className="text-xs text-muted-foreground">{help}</p>
      {children}
    </fieldset>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1">
      <label htmlFor={htmlFor} className="text-xs font-semibold">
        {label}
      </label>
      {children}
    </div>
  );
}

/** A select that adds a value to a list, with the chosen values shown as removable chips. */
function ChipPicker<T extends string>({ id, label, options, values, onChange, max = 10 }: { id: string; label: string; options: { value: T; label: string }[]; values: T[]; onChange: (values: T[]) => void; max?: number }) {
  const name = (value: T) => options.find((option) => option.value === value)?.label ?? value;
  return (
    <Field label={label} htmlFor={id}>
      <NativeSelect
        id={id}
        value=""
        disabled={values.length >= max}
        onChange={(event) => {
          const value = event.target.value as T;
          if (value && !values.includes(value)) onChange([...values, value]);
        }}
      >
        <option value="">{values.length >= max ? `At most ${max}` : values.length > 0 ? "Add another..." : "Any"}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={values.includes(option.value)}>
            {option.label}
          </option>
        ))}
      </NativeSelect>
      {values.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {values.map((value) => (
            <Badge key={value} variant="secondary" className="gap-1 pr-1">
              {name(value)}
              <button type="button" aria-label={`Remove ${name(value)}`} title={`Remove ${name(value)}`} onClick={() => onChange(values.filter((item) => item !== value))} className="rounded-full p-0.5 hover:bg-surface">
                <X className="size-3" />
              </button>
            </Badge>
          ))}
        </div>
      ) : null}
    </Field>
  );
}

function AgeBoxes({ name, values, onChange }: { name: string; values: AgeBucket[]; onChange: (values: AgeBucket[]) => void }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1" role="group" aria-label={name}>
      {AGE_BUCKETS.map(([value, label]) => (
        <label key={value} className="flex items-center gap-1.5 text-sm">
          <input type="checkbox" checked={values.includes(value)} onChange={() => onChange(toggle(values, value))} />
          {label}
        </label>
      ))}
    </div>
  );
}

function GenderSelect({ id, values, onChange }: { id: string; values: Gender[]; onChange: (values: Gender[]) => void }) {
  return (
    <NativeSelect id={id} value={values.length === 1 ? values[0] : ""} onChange={(event) => onChange(event.target.value ? [event.target.value as Gender] : [])}>
      <option value="">Any</option>
      {GENDERS.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </NativeSelect>
  );
}

/** What "View details" shows: Meta's numbers for one creator, each with what it means. */
function Details({ details }: { details: CreatorInsights }) {
  const period = details.period ? (PERIOD_TEXT[details.period] ?? details.period.replace(/_/g, " ")) : "the period Meta uses by default";
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
      <div className="sm:col-span-2 lg:col-span-4">
        <dt className="font-semibold">Bio</dt>
        <dd className="text-muted-foreground">{details.biography ?? "No bio returned by Meta."}</dd>
      </div>
      <div>
        <dt className="font-semibold">Followers</dt>
        <dd className="stat-number text-lg">{number(details.followers)}</dd>
        <dd className="text-xs text-muted-foreground">Everyone who follows this account.</dd>
      </div>
      <div>
        <dt className="font-semibold">Reach</dt>
        <dd className="stat-number text-lg">{number(details.reach)}</dd>
        <dd className="text-xs text-muted-foreground">Accounts that saw their content in {period}.</dd>
      </div>
      <div>
        <dt className="font-semibold">Engaged accounts</dt>
        <dd className="stat-number text-lg">{number(details.engagedAccounts)}</dd>
        <dd className="text-xs text-muted-foreground">Accounts that liked, commented, shared or saved their content in {period}.</dd>
      </div>
      <div>
        <dt className="font-semibold">Country and category</dt>
        <dd>{[details.country, details.category].filter(Boolean).join(", ") || "Not returned by Meta"}</dd>
        <dd className="text-xs text-muted-foreground">Where the creator is, and the kind of account.</dd>
      </div>
    </dl>
  );
}

type DetailState = { loading: boolean; details?: CreatorInsights; error?: string };

/**
 * "Search Instagram Creator Marketplace" on a campaign's Discovery tab (admin
 * only). Filters by industry, reach, audience and creator; shows Meta's results;
 * a person looks at a creator's numbers and sends the ones they choose to the
 * Review queue. Nothing is sent to any creator.
 */
export function MarketplaceSearch({ campaignId, account, options }: { campaignId: string; account: SearchAccount | null; options: MarketplaceSearchOptions }) {
  const [filters, setFilters] = useState<MarketplaceFilters>(emptyMarketplaceFilters);
  const [searched, setSearched] = useState<MarketplaceFilters | null>(null);
  const [rows, setRows] = useState<SearchRow[]>([]);
  const [after, setAfter] = useState<string | null>(null);
  const [sample, setSample] = useState(false);
  const [withoutUsername, setWithoutUsername] = useState(0);
  const [searchedAs, setSearchedAs] = useState<SearchAccount | null>(account);
  const [busy, setBusy] = useState<"search" | "more" | "add" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [details, setDetails] = useState<Record<string, DetailState>>({});

  // Both lists come from the server: Intl names differ between Node and the browser, which broke hydration.
  const { countries, languages } = options;

  const set = <K extends keyof MarketplaceFilters>(key: K, value: MarketplaceFilters[K]) => setFilters((current) => ({ ...current, [key]: value }));
  const maxOptions = MAX_FOLLOWER_PRESETS.filter((value) => filters.minFollowers === null || value > filters.minFollowers);

  async function search(more: boolean) {
    const used = more && searched ? searched : filters;
    setBusy(more ? "more" : "search");
    setError(null);
    setAdded(null);
    const result = await searchMarketplaceAction(campaignId, used, more ? after : null);
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setSearched(used);
    setSearchedAs(result.account);
    setAfter(result.after);
    setSample((current) => (more ? current || result.sample : result.sample));
    setWithoutUsername((current) => (more ? current : 0) + result.withoutUsername);
    if (more) {
      setRows((current) => {
        const seen = new Set(current.map((row) => row.username));
        return [...current, ...result.rows.filter((row) => !seen.has(row.username))];
      });
    } else {
      setRows(result.rows);
      setSelected(new Set());
      setDetails({});
    }
  }

  async function viewDetails(username: string) {
    const current = details[username];
    if (current?.loading) return;
    if (current && !current.error) {
      // Open: close it.
      setDetails((all) => Object.fromEntries(Object.entries(all).filter(([name]) => name !== username)));
      return;
    }
    setDetails((current) => ({ ...current, [username]: { loading: true } }));
    const result = await creatorInsightsAction(campaignId, username);
    setDetails((current) => ({ ...current, [username]: result.ok ? { loading: false, details: result.details } : { loading: false, error: result.error } }));
  }

  async function addSelected() {
    setBusy("add");
    setError(null);
    setAdded(null);
    const usernames = [...selected];
    const result = await addMarketplaceCreatorsToReviewAction(campaignId, usernames, searched ?? undefined);
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setRows((current) =>
      current.map((row) => {
        const outcome = result.outcomes[row.username];
        if (!outcome) return row;
        return { ...row, status: outcome === "added" ? "in_campaign" : outcome === "blocked" ? "do_not_contact" : row.status === "new" ? "in_portal" : row.status };
      }),
    );
    setSelected(new Set());
    const parts = [`${result.added} added to the Review queue as Discovered`];
    if (result.alreadyKnown > 0) parts.push(`${result.alreadyKnown} already in your campaigns`);
    if (result.skipped > 0) parts.push(`${result.skipped} on the do-not-contact list, not added`);
    if (result.detailsMissing > 0) parts.push(`${result.detailsMissing} added without Meta's details`);
    setAdded(`${parts.join(", ")}.`);
  }

  // Only creators not yet in your campaigns can be sent (one another brand works with counts as new): one already in your campaigns would not be added again.
  const selectable = (row: SearchRow) => row.status === "new";

  const full = selected.size >= MAX_PICK;

  return (
    <section className="card overflow-hidden" aria-labelledby="marketplace-search-title">
      <div className="border-b px-4 py-3">
        <h2 id="marketplace-search-title">Search Instagram Creator Marketplace</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Find creators on Meta&apos;s Instagram Creator Marketplace with the filters below, check their numbers, and send the ones you choose to the Review queue. Nobody is contacted.
        </p>
        {searchedAs ? (
          <p className="mt-1 text-sm">
            Searching as <span className="font-semibold">{searchedAs.igUsername ? `@${searchedAs.igUsername}` : "the brand's Instagram account"}</span>
            {searchedAs.source === "login" ? ", connected with Facebook Login." : ", connected with the server's Page token."}
          </p>
        ) : null}
      </div>

      {!account ? (
        <p className="p-4 text-sm text-muted-foreground">
          Instagram is not connected yet, so the Creator Marketplace cannot be searched. An admin can connect it in{" "}
          <Link href="/admin#instagram" className="font-semibold text-primary underline-offset-4 hover:underline">
            Admin › Connected Instagram account
          </Link>
          .
        </p>
      ) : (
        <form
          className="grid gap-4 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void search(false);
          }}
        >
          <div className="grid gap-3 lg:grid-cols-2">
            <Group title="Industry" help={`What the creator posts about. Pick up to ${MAX_INTERESTS} interests, and add keywords to narrow it down (for example "block print" or "home decor").`}>
              <div className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-2" role="group" aria-label="Interests">
                {INTERESTS.map(([value, label]) => {
                  const checked = filters.interests.includes(value);
                  return (
                    <label key={value} className="flex items-center gap-1.5 text-sm">
                      <input type="checkbox" checked={checked} disabled={!checked && filters.interests.length >= MAX_INTERESTS} onChange={() => set("interests", toggle<Interest>(filters.interests, value))} />
                      {label}
                    </label>
                  );
                })}
              </div>
              <Field label="Keywords" htmlFor="mk-query">
                <Input id="mk-query" value={filters.query} maxLength={100} placeholder="e.g. block print" onChange={(event) => set("query", event.target.value)} />
              </Field>
            </Group>

            <div className="grid content-start gap-3">
              <Group title="Reach" help="How many followers the creator has. Meta only accepts these steps.">
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Followers from" htmlFor="mk-min">
                    <NativeSelect
                      id="mk-min"
                      value={filters.minFollowers ?? ""}
                      onChange={(event) => {
                        const min = event.target.value === "" ? null : Number(event.target.value);
                        setFilters((current) => ({ ...current, minFollowers: min, maxFollowers: current.maxFollowers !== null && min !== null && current.maxFollowers <= min ? null : current.maxFollowers }));
                      }}
                    >
                      <option value="">Any</option>
                      {MIN_FOLLOWER_PRESETS.map((value) => (
                        <option key={value} value={value}>
                          {followersLabel(value)}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field label="Followers up to" htmlFor="mk-max">
                    <NativeSelect id="mk-max" value={filters.maxFollowers ?? ""} onChange={(event) => set("maxFollowers", event.target.value === "" ? null : Number(event.target.value))}>
                      <option value="">Any</option>
                      {maxOptions.map((value) => (
                        <option key={value} value={value}>
                          {followersLabel(value)}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                </div>
              </Group>

              <Group title="Audience" help="Who follows the creator: where most of their followers live, their age and gender.">
                <ChipPicker id="mk-audience-country" label="Audience country" options={countries} values={filters.audienceCountries} onChange={(values) => set("audienceCountries", values)} />
                <Field label="Audience age">
                  <AgeBoxes name="Audience age" values={filters.audienceAgeBuckets} onChange={(values) => set("audienceAgeBuckets", values)} />
                </Field>
                <Field label="Audience mostly" htmlFor="mk-audience-gender">
                  <GenderSelect id="mk-audience-gender" values={filters.audienceGender} onChange={(values) => set("audienceGender", values)} />
                </Field>
              </Group>
            </div>
          </div>

          <Group title="Creator" help="About the creator: where they live, gender, age and language, and whether they are verified or show a contact email.">
            <div className="grid gap-3 md:grid-cols-3">
              <ChipPicker id="mk-creator-country" label="Creator country" options={countries} values={filters.creatorCountries} onChange={(values) => set("creatorCountries", values)} />
              <ChipPicker<Language> id="mk-language" label="Language" options={languages} values={filters.creatorLanguages} onChange={(values) => set("creatorLanguages", values)} />
              <Field label="Creator gender" htmlFor="mk-creator-gender">
                <GenderSelect id="mk-creator-gender" values={filters.creatorGender} onChange={(values) => set("creatorGender", values)} />
              </Field>
            </div>
            <Field label="Creator age">
              <AgeBoxes name="Creator age" values={filters.creatorAgeBuckets} onChange={(values) => set("creatorAgeBuckets", values)} />
            </Field>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={filters.verifiedOnly} onChange={(event) => set("verifiedOnly", event.target.checked)} />
                Verified accounts only
              </label>
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={filters.hasContactEmail} onChange={(event) => set("hasContactEmail", event.target.checked)} />
                Has a public contact email
              </label>
            </div>
          </Group>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="action" disabled={busy !== null} title="Ask Meta for creators that match these filters">
              {busy === "search" ? <Loader2 className="animate-spin" /> : <Search />}
              {busy === "search" ? "Searching..." : "Search"}
            </Button>
            <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => setFilters(emptyMarketplaceFilters())} title="Clear every filter">
              Clear filters
            </Button>
            <p className="text-xs text-muted-foreground">Search shows Meta&apos;s results here only. Nothing is saved until you send creators to the Review queue.</p>
          </div>
        </form>
      )}

      {error ? (
        <p role="alert" className="mx-4 mb-4 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive">
          {error}
        </p>
      ) : null}

      {searched ? (
        <div className="border-t">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div>
              <h3 className="font-semibold">Results</h3>
              <p className="text-xs text-muted-foreground">
                {rows.length} {rows.length === 1 ? "creator" : "creators"} shown
                {withoutUsername > 0 ? `; ${withoutUsername} more came back without a username and are not shown` : ""}. Click View details to see a creator&apos;s bio, followers and reach. Tick the ones you want ({MAX_PICK} at a time), then send them to the Review queue, where a person approves or rejects each one.
              </p>
              {sample ? <p className="mt-1 text-xs font-semibold text-muted-foreground">Meta returns sample creators until our app is approved.</p> : null}
            </div>
            <Button type="button" variant="action" disabled={selected.size === 0 || busy !== null} onClick={addSelected} title={`Add the ticked creators (up to ${MAX_PICK} at a time) to this campaign as Discovered, for a person to approve in the Review queue`}>
              {busy === "add" ? <Loader2 className="animate-spin" /> : null}
              Add selected to Review queue{selected.size > 0 ? ` (${selected.size})` : ""}
            </Button>
          </div>
          {added ? (
            <p role="status" className="mx-4 mb-3 rounded-md border px-3 py-2 text-sm">
              {added}{" "}
              <Link href={`/campaigns/${campaignId}/review`} className="font-semibold text-primary underline-offset-4 hover:underline">
                Open the Review queue
              </Link>
            </p>
          ) : null}
          {rows.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">Meta found no creators for these filters. Try fewer filters.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <span className="sr-only">Select</span>
                  </TableHead>
                  <TableHead>Creator</TableHead>
                  <TableHead>Bio</TableHead>
                  <TableHead>Country</TableHead>
                  <TableHead>Meta badges</TableHead>
                  <TableHead>In the portal</TableHead>
                  <TableHead>
                    <span className="sr-only">Details</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const state = details[row.username];
                  return [
                    <TableRow key={row.username}>
                      <TableCell>
                        <input
                          type="checkbox"
                          aria-label={`Select @${row.username}`}
                          title={!selectable(row) ? STATUS_TEXT[row.status] : full && !selected.has(row.username) ? `You can send ${MAX_PICK} creators at a time` : `Select @${row.username}`}
                          disabled={!selectable(row) || (full && !selected.has(row.username))}
                          checked={selected.has(row.username)}
                          onChange={() =>
                            setSelected((current) => {
                              const next = new Set(current);
                              if (next.has(row.username)) next.delete(row.username);
                              else next.add(row.username);
                              return next;
                            })
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {row.profilePictureUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={row.profilePictureUrl} alt={row.username} referrerPolicy="no-referrer" loading="lazy" className="size-9 shrink-0 rounded-full border object-cover" />
                          ) : (
                            <span className="size-9 shrink-0 rounded-full border bg-surface-2" aria-hidden />
                          )}
                          <div className="min-w-0">
                            <a href={`https://www.instagram.com/${row.username}/`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold hover:underline" title="Open this profile on Instagram in a new tab">
                              @{row.username}
                              {row.verified ? <BadgeCheck className="size-4 text-primary" aria-label="Verified account" /> : null}
                            </a>
                            {row.category ? <div className="text-xs text-muted-foreground">{row.category}</div> : null}
                            {row.portfolioUrl ? (
                              <a href={row.portfolioUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-xs text-primary hover:underline">
                                Portfolio <ExternalLink className="size-3" />
                              </a>
                            ) : null}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="max-w-xs whitespace-normal">
                        <span className="line-clamp-2 text-sm text-muted-foreground" title={row.biography ?? undefined}>
                          {row.biography ?? "No bio"}
                        </span>
                      </TableCell>
                      <TableCell>{row.country ?? "Not given"}</TableCell>
                      <TableCell className="max-w-56 whitespace-normal">
                        <div className="flex flex-wrap gap-1">
                          {row.verified ? <Badge>Verified</Badge> : null}
                          {row.onboarded ? <Badge variant="outline">On the Marketplace</Badge> : null}
                          {row.badges.map((badge) => (
                            <Badge key={badge} variant="secondary">
                              {badge}
                            </Badge>
                          ))}
                          {!row.verified && !row.onboarded && row.badges.length === 0 ? <span className="text-xs text-muted-foreground">None</span> : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-sm">{STATUS_TEXT[row.status]}</TableCell>
                      <TableCell className="text-right">
                        <Button type="button" size="xs" variant="outline" onClick={() => viewDetails(row.username)} disabled={state?.loading} aria-expanded={Boolean(state && !state.loading && state.details)} title="Show this creator's bio, followers, reach and engaged accounts from Meta">
                          {state?.loading ? <Loader2 className="animate-spin" /> : null}
                          {state && !state.loading && state.details ? "Hide details" : "View details"}
                        </Button>
                      </TableCell>
                    </TableRow>,
                    state && !state.loading ? (
                      <TableRow key={`${row.username}-details`} className="bg-surface-2/50 hover:bg-surface-2/50">
                        <TableCell />
                        <TableCell colSpan={6} className="whitespace-normal py-3">
                          {state.details ? <Details details={state.details} /> : <p className="text-sm text-destructive">{state.error}</p>}
                        </TableCell>
                      </TableRow>
                    ) : null,
                  ];
                })}
              </TableBody>
            </Table>
          )}
          {after ? (
            <div className="border-t p-3 text-center">
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => search(true)} title="Ask Meta for the next page of creators for the same filters">
                {busy === "more" ? <Loader2 className="animate-spin" /> : null}
                Load more
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
