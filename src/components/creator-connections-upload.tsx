"use client";

import { FileSpreadsheet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { linkConnectionsName, markConnectionsNotCreator, searchConnectionsCreators, uploadConnectionsFile } from "@/actions/creator-connections";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { compactConnectionsGrid, connectionsUploadProblem, detectConnectionsShape, NOT_A_CONNECTIONS_FILE, TOO_BIG_TO_SEND } from "@/lib/creator-connections-file";
import type { ConnectionsImportResult } from "@/lib/creator-connections-import";
import type { SuggestedMatch } from "@/lib/creator-connections";

type Brand = { id: string; name: string };

const dollars = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (value: number, one: string, many: string) => `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;

/** Opens the CSV in the browser (the long quoted subtitle can run over several lines; the reader keeps it as one cell). */
async function readCsv(file: File): Promise<string[][]> {
  const Papa = (await import("papaparse")).default;
  return Papa.parse<string[]>((await file.text()).replace(/^﻿/, ""), { skipEmptyLines: "greedy" }).data;
}

/** A file too big for one upload ends with this error from Next.js; anything else is a file that would not open. */
function uploadError(error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  if (/body|size|limit|413/i.test(text)) return TOO_BIG_TO_SEND;
  return "The file could not be opened. Upload the CSV exactly as Seller Central gave it.";
}

const SHAPE_TEXT = {
  performance: "Performance file (sales by day, creator and product)",
  content: "Content file (links to what creators posted)",
} as const;

/**
 * "Upload a Creator Connections download": the performance file or the content
 * file from Seller Central › Creator Connections, CSV only. Which one it is
 * comes from its first row, and is said as soon as the file is chosen.
 */
export function ConnectionsUpload({ brands }: { brands: Brand[] }) {
  const router = useRouter();
  const [brand, setBrand] = useState(brands.length === 1 ? brands[0].id : "");
  const [file, setFile] = useState<File | null>(null);
  const [shape, setShape] = useState<keyof typeof SHAPE_TEXT | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ConnectionsImportResult | null>(null);

  async function pick(chosen: File | null) {
    setFile(chosen);
    setShape(null);
    setFileError(null);
    setResult(null);
    if (!chosen) return;
    if (/\.zip$/i.test(chosen.name)) {
      setFileError("This is a .zip file. Unzip it first (right-click, Extract all) and upload the result_....csv inside.");
      return;
    }
    if (!/\.csv$/i.test(chosen.name)) {
      setFileError("Upload the CSV file from Seller Central › Creator Connections.");
      return;
    }
    try {
      const found = detectConnectionsShape(await readCsv(chosen));
      if (found) setShape(found);
      else setFileError(NOT_A_CONNECTIONS_FILE);
    } catch (error) {
      setFileError(uploadError(error));
    }
  }

  async function submit() {
    if (!file) return;
    setBusy(true);
    setResult(null);
    try {
      // Only the header and the columns the portal reads are sent (never the long subtitle).
      const rows = compactConnectionsGrid(await readCsv(file));
      // Too many rows, or too large for one upload: said here, before anything is sent.
      const problem = connectionsUploadProblem(rows);
      if (problem) {
        setResult({ ok: false, error: problem });
        return;
      }
      const outcome = await uploadConnectionsFile({ brandId: brand, rows, fileName: file.name });
      setResult(outcome);
      if (outcome.ok) router.refresh();
    } catch (error) {
      setResult({ ok: false, error: uploadError(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3">
      {brands.length > 1 ? (
        <div className="grid gap-1.5">
          <Label htmlFor="ccf-brand">Brand</Label>
          <NativeSelect id="ccf-brand" value={brand} onChange={(event) => setBrand(event.target.value)}>
            <option value="">Choose the brand</option>
            {brands.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </NativeSelect>
        </div>
      ) : null}
      <label htmlFor="ccf-file" className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed border-border bg-surface px-4 py-3 hover:border-primary hover:bg-primary-faint">
        <FileSpreadsheet className="size-5 shrink-0 text-primary-text" strokeWidth={1.9} />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{file ? file.name : "Choose the CSV file"}</span>
        <input
          id="ccf-file"
          type="file"
          accept=".csv,text/csv"
          className="sr-only"
          onChange={(event) => {
            const chosen = event.target.files?.[0] ?? null;
            // Cleared at once, so choosing the same file again (after fixing it) is read again.
            event.target.value = "";
            void pick(chosen);
          }}
        />
      </label>
      {shape ? <p className="text-xs font-semibold text-foreground">Found: {SHAPE_TEXT[shape]}.</p> : null}
      {fileError ? (
        <p role="alert" className="rounded-xl bg-danger-soft px-4 py-3 text-sm font-semibold text-danger-text">
          {fileError}
        </p>
      ) : null}
      <Button onClick={submit} disabled={busy || !file || !shape || (brands.length > 1 && !brand)}>
        {busy ? "Reading..." : "Upload file"}
      </Button>
      {file && shape && brands.length > 1 && !brand ? <p className="text-xs font-semibold text-warning-text">Choose the brand first.</p> : null}
      {result ? (
        result.ok ? (
          <div role="status" className="rounded-xl bg-success-soft px-4 py-3 text-sm text-success-text">
            {result.shape === "performance" ? (
              <>
                <p className="font-bold">
                  {result.from} to {result.to} ({count(result.days, "day", "days")}): {count(result.creators, "creator", "creators")}, {count(result.orders, "order", "orders")}, {dollars(result.salesUsd)} sales, {dollars(result.commissionUsd)} commission.
                </p>
                <p className="mt-1 text-xs text-foreground">
                  {count(result.rows, "row", "rows")} saved.
                  {result.replaced > 0 ? ` ${count(result.replaced, "row", "rows")} from earlier uploads for the same days were replaced, so nothing counts twice.` : ""}
                  {result.merged > 0 ? ` ${count(result.merged, "row was", "rows were")} listed twice and added together.` : ""}
                  {result.skipped > 0 ? ` ${count(result.skipped, "row", "rows")} left out (no date, creator or product, or a figure that is not a number).` : ""}
                  {result.otherBrandRows > 0 ? ` ${count(result.otherBrandRows, "row", "rows")} of ${result.otherBrandName}'s campaigns left out: upload the same file under ${result.otherBrandName} for those.` : ""}
                </p>
              </>
            ) : (
              <>
                <p className="font-bold">
                  {count(result.added, "content link", "content links")} added from {count(result.creators, "creator", "creators")}.
                </p>
                <p className="mt-1 text-xs text-foreground">
                  {result.alreadyHad > 0 ? `${count(result.alreadyHad, "link was", "links were")} already saved. ` : ""}
                  {result.skipped > 0 ? `${count(result.skipped, "row", "rows")} left out (no creator, or not a web link). ` : ""}
                  {result.otherBrandRows > 0 ? `${count(result.otherBrandRows, "row", "rows")} of ${result.otherBrandName}'s campaigns left out: upload the same file under ${result.otherBrandName} for those. ` : ""}
                </p>
              </>
            )}
            {result.unlinked.length > 0 ? (
              <p className="mt-2 text-xs font-semibold text-foreground">
                {count(result.unlinked.length, "name is", "names are")} not linked to one of our creators yet. Link each one in Names to link below: no need to upload again.
              </p>
            ) : null}
          </div>
        ) : (
          <p role="alert" className="rounded-xl bg-danger-soft px-4 py-3 text-sm font-semibold text-danger-text">
            {result.error}
          </p>
        )
      ) : null}
    </div>
  );
}

export type NameToLinkView = { brandId: string; brandName: string | null; amazonCreatorName: string; creatorKey: string; orders: number; salesUsd: number; links: number; suggestions: SuggestedMatch[] };
export type MarkedNameView = { brandId: string; brandName: string | null; amazonCreatorName: string };

const matchLabel = (match: SuggestedMatch) => `${match.name}${match.handle ? ` (@${match.handle})` : ""} · ${match.reason}`;

/**
 * One Amazon name from the uploads that is not linked yet: the portal suggests
 * creators that look alike, and any of the brand's creators can be searched
 * for; a person picks one and presses Link, or marks the name as not one of
 * ours. Nothing is linked without that press.
 */
function NameRow({ entry, canChange, onDone }: { entry: NameToLinkView; canChange: boolean; onDone: (text: string) => void }) {
  const router = useRouter();
  const [choice, setChoice] = useState("");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<SuggestedMatch[]>(entry.suggestions);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function search() {
    setError(null);
    start(async () => {
      const outcome = await searchConnectionsCreators({ brandId: entry.brandId, query });
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      setFound(outcome.matches);
      setChoice("");
      if (outcome.matches.length === 0) setError("No creator of this brand has that name or handle. If they are new, add them as a creator first.");
    });
  }

  function act(kind: "link" | "not") {
    setError(null);
    start(async () => {
      const outcome = kind === "link" ? await linkConnectionsName({ brandId: entry.brandId, name: entry.amazonCreatorName, influencerId: choice }) : await markConnectionsNotCreator({ brandId: entry.brandId, name: entry.amazonCreatorName, marked: true });
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      // Said by the list, not this row: the row leaves the list when the page refreshes.
      onDone(outcome.message);
      router.refresh();
    });
  }

  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-bold">{entry.amazonCreatorName}</span>
        <span className="text-xs text-muted-foreground">
          {entry.brandName ? `${entry.brandName} · ` : ""}
          {[entry.orders ? count(entry.orders, "order", "orders") : null, entry.salesUsd ? `${dollars(entry.salesUsd)} sales` : null, entry.links ? count(entry.links, "content link", "content links") : null].filter(Boolean).join(", ") || "no sales yet"}
        </span>
      </div>
      {canChange ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {found.length > 0 ? (
              <>
                <NativeSelect aria-label={`Which of our creators is ${entry.amazonCreatorName}?`} value={choice} onChange={(event) => setChoice(event.target.value)} className="min-w-0 flex-1">
                  <option value="">{found === entry.suggestions ? "Looks alike: which of our creators is this?" : "Which of our creators is this?"}</option>
                  {found.map((match) => (
                    <option key={match.influencerId} value={match.influencerId}>
                      {matchLabel(match)}
                    </option>
                  ))}
                </NativeSelect>
                <Button type="button" size="sm" disabled={pending || !choice} onClick={() => act("link")}>
                  Link
                </Button>
              </>
            ) : (
              <span className="flex-1 text-xs text-muted-foreground">No look-alike found. Search for the creator, or add them first if they are new.</span>
            )}
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => act("not")}>
              Not one of our creators
            </Button>
          </div>
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              search();
            }}
          >
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search our creators by name or handle" aria-label={`Search our creators for ${entry.amazonCreatorName}`} className="min-w-0 flex-1" />
            <Button type="submit" size="sm" variant="outline" disabled={pending || query.trim().replace(/^@/, "").length < 2}>
              Search
            </Button>
          </form>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs font-semibold text-danger-text">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** A name marked as not one of our creators, with Undo to put it back in Names to link. */
function MarkedRow({ entry, canChange, onDone }: { entry: MarkedNameView; canChange: boolean; onDone: (text: string) => void }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function undo() {
    setError(null);
    start(async () => {
      const outcome = await markConnectionsNotCreator({ brandId: entry.brandId, name: entry.amazonCreatorName, marked: false });
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      onDone(outcome.message);
      router.refresh();
    });
  }

  return (
    <li className="grid gap-1 px-4 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1">
          {entry.amazonCreatorName}
          {entry.brandName ? <span className="text-xs text-muted-foreground"> · {entry.brandName}</span> : null}
        </span>
        {canChange ? (
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={undo}>
            Undo
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-xs font-semibold text-danger-text">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** The Amazon names in the Creator Connections uploads that are not linked to a creator yet, per brand, and the ones marked as not ours. */
export function ConnectionsNamesToLink({ names, total, marked, editable }: { names: NameToLinkView[]; total: number; marked: MarkedNameView[]; editable: string[] }) {
  // What the last Link, Not one of our creators or Undo did: kept here, since the row it came from leaves the list on refresh.
  const [done, setDone] = useState<string | null>(null);
  if (names.length === 0 && marked.length === 0 && !done) return null;
  return (
    <div className="min-w-0">
      <p className="label">Names to link</p>
      <p className="mt-1 mb-2 text-xs text-muted-foreground">
        Amazon names from the uploads that are not linked to one of our creators yet{total > names.length ? ` (showing ${names.length} of ${total}, most sales first)` : ""}. The portal only suggests: pick the right creator (or search for them) and press Link. Linking a name once links all its months and content links.
      </p>
      {done ? (
        <p role="status" className="mb-2 rounded-xl bg-success-soft px-4 py-2.5 text-sm font-semibold text-success-text">
          {done}
        </p>
      ) : null}
      {names.length > 0 ? (
        <ul className="divide-y rounded-xl border">
          {names.map((entry) => (
            <NameRow key={`${entry.brandId}:${entry.creatorKey}`} entry={entry} canChange={editable.includes(entry.brandId)} onDone={setDone} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">Every name in the uploads is linked or marked.</p>
      )}
      {marked.length > 0 ? (
        <details className="disclosure mt-2">
          <summary className="text-xs font-semibold">Marked as not ours ({marked.length})</summary>
          <ul className="mt-2 divide-y rounded-xl border">
            {marked.map((entry) => (
              <MarkedRow key={`${entry.brandId}:${entry.amazonCreatorName}`} entry={entry} canChange={editable.includes(entry.brandId)} onDone={setDone} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
