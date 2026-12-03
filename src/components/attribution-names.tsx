"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { linkAttributionName, markNotCreator, searchAttributionCreators } from "@/actions/amazon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CreatorChoice } from "@/lib/attribution-match";
import type { UnmatchedName } from "@/lib/attribution-names";

const dollars = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const choiceLabel = (creator: CreatorChoice) => `${creator.name}${creator.handle ? ` (@${creator.handle})` : ""} · ${creator.campaign}`;

/**
 * One name from the Attribution uploads that matches no creator: link it to a creator (a person
 * searches and confirms; a suggestion from the name only preselects), or mark it Not a creator.
 */
function NameRow({ brandId, row, onDone }: { brandId: string; row: UnmatchedName; onDone: (text: string) => void }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<CreatorChoice[]>(row.suggestions);
  const [picked, setPicked] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // Set when the chosen creator already has figures for the same days from another level: the person decides.
  const [alreadyCounted, setAlreadyCounted] = useState<string | null>(null);

  async function search() {
    setBusy(true);
    setMessage(null);
    const outcome = await searchAttributionCreators({ brandId, query });
    setBusy(false);
    if (!outcome.ok) {
      setMessage({ ok: false, text: outcome.error });
      return;
    }
    setFound(outcome.creators);
    setPicked("");
    if (outcome.creators.length === 0) setMessage({ ok: false, text: "No creator in this brand matches that name or handle." });
  }

  function pick(campaignCreatorId: string) {
    setPicked(campaignCreatorId);
    setAlreadyCounted(null);
    setMessage(null);
  }

  async function confirm(countBoth = false) {
    if (!picked) return;
    setBusy(true);
    setMessage(null);
    const outcome = await linkAttributionName({ brandId, campaignCreatorId: picked, name: row.name, countBoth });
    setBusy(false);
    if (!outcome.ok) {
      setAlreadyCounted(outcome.alreadyCounted ?? null);
      setMessage({ ok: false, text: outcome.error });
      return;
    }
    const who = found.find((creator) => creator.campaignCreatorId === picked)?.name ?? "the creator";
    // Said by the list, not this row: the row leaves the list when the page refreshes.
    onDone(outcome.attached ? `Linked "${row.name}" to ${who}. ${outcome.purchases} ${outcome.purchases === 1 ? "order" : "orders"}, ${dollars(outcome.productSales)} from the uploads now count for them.` : `Linked "${row.name}" to ${who}. Its figures count for them from the next upload.`);
    router.refresh();
  }

  async function notCreator() {
    setBusy(true);
    setMessage(null);
    const outcome = await markNotCreator({ brandId, name: row.name, marked: true });
    setBusy(false);
    if (!outcome.ok) {
      setMessage({ ok: false, text: outcome.error });
      return;
    }
    onDone(`Marked "${row.name}" Not a creator. Its figures are added up under Other Attribution campaigns, never as creator sales.`);
    router.refresh();
  }

  return (
    <li className="grid gap-2 px-5 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-sm font-semibold">{row.name}</p>
          <p className="text-xs text-muted-foreground">
            {row.clicks.toLocaleString("en-US")} clicks · {row.purchases.toLocaleString("en-US")} orders
            {row.productSales !== null ? ` · ${dollars(row.productSales)}` : ""}
            {row.campaign && row.campaign !== row.name ? ` · campaign ${row.campaign}` : ""}
          </p>
          {row.hint ? <p className="text-xs font-semibold text-warning-text">{row.hint}</p> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
            Link to a creator
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={notCreator} disabled={busy}>
            Not a creator
          </Button>
        </div>
      </div>
      {!open && row.suggestions.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Looks like: <span className="font-semibold text-foreground">{row.suggestions.map(choiceLabel).join("; ")}</span>. Open Link to a creator to check and confirm.
        </p>
      ) : null}
      {open ? (
        <div className="grid gap-2 rounded-xl border bg-surface-2/60 p-3">
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void search();
            }}
          >
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Creator's name or handle" aria-label={`Search a creator for ${row.name}`} className="min-w-0 flex-1" />
            <Button type="submit" variant="outline" disabled={busy || query.trim().length < 2}>
              Search
            </Button>
          </form>
          {found.length > 0 ? (
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-xs font-semibold">{found === row.suggestions ? "Suggested from the name: check it is the right person" : "Choose the creator"}</legend>
              {found.map((creator) => (
                <label key={creator.campaignCreatorId} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input type="radio" name={`link-${row.name}`} value={creator.campaignCreatorId} checked={picked === creator.campaignCreatorId} onChange={() => pick(creator.campaignCreatorId)} className="accent-primary" />
                  {choiceLabel(creator)}
                </label>
              ))}
            </fieldset>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => void confirm()} disabled={busy || !picked}>
              Confirm link
            </Button>
            {alreadyCounted ? (
              <Button type="button" size="sm" variant="outline" onClick={() => void confirm(true)} disabled={busy || !picked}>
                Link anyway
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {message ? (
        <p role={message.ok ? "status" : "alert"} className={message.ok ? "text-xs font-semibold text-success-text" : "text-xs font-semibold text-danger-text"}>
          {message.text}
        </p>
      ) : null}
    </li>
  );
}

/** A name marked Not a creator, with a way to take the mark off. */
function MarkedRow({ brandId, name, onDone }: { brandId: string; name: string; onDone: (text: string) => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <li className="grid gap-1 px-5 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 break-all font-mono">{name}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const outcome = await markNotCreator({ brandId, name, marked: false });
            setBusy(false);
            if (!outcome.ok) {
              setError(outcome.error);
              return;
            }
            onDone(`"${name}" is no longer marked Not a creator.`);
            router.refresh();
          }}
        >
          Undo
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-xs font-semibold text-danger-text">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** One brand's names from the Attribution uploads that need a person: link to a creator, or Not a creator. */
export function AttributionNames({ brandId, title, unmatched, marked }: { brandId: string; title: string; unmatched: UnmatchedName[]; marked: string[] }) {
  // What the last Link, Not a creator or Undo did: kept here, since the row it came from leaves the list on refresh.
  const [done, setDone] = useState<string | null>(null);
  if (unmatched.length === 0 && marked.length === 0 && !done) return null;
  return (
    <section id={`unmatched-${brandId}`} className="card mb-6 overflow-hidden" aria-label={title}>
      <div className="border-b px-5 py-4">
        <h2>{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Names in the last Campaigns upload (and the Ad groups uploads since) that no creator&apos;s link uses. Link each to the creator it belongs to (its sales then count for them at once, no new upload), or mark it Not a creator (ads, discounts, other tools): those are added up apart and never counted as creator sales.
        </p>
      </div>
      {done ? (
        <p role="status" className="border-b bg-success-soft px-5 py-3 text-sm font-semibold text-success-text">
          {done}
        </p>
      ) : null}
      {unmatched.length > 0 ? (
        <ul className="divide-y">
          {unmatched.map((row) => (
            <NameRow key={row.name} brandId={brandId} row={row} onDone={setDone} />
          ))}
        </ul>
      ) : (
        <p className="px-5 py-4 text-sm text-muted-foreground">Every name in the last uploads is linked or marked.</p>
      )}
      {marked.length > 0 ? (
        <details className="disclosure border-t px-5 py-3">
          <summary>
            {marked.length} {marked.length === 1 ? "name" : "names"} marked Not a creator
          </summary>
          <ul className="mt-2 divide-y rounded-xl border">
            {marked.map((name) => (
              <MarkedRow key={name} brandId={brandId} name={name} onDone={setDone} />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
