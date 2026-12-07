"use client";

import { cn } from "cn";
import { FileSpreadsheet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { removeAttributionUpload, uploadAttributionProducts, uploadAttributionReport, uploadBusinessReport } from "@/actions/amazon";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { AttributionImportResult, AttributionProductsImportResult, BusinessImportResult } from "@/lib/amazon-import";
import { compactGrid, readAttributionProducts, readAttributionReport } from "@/lib/amazon-reports";
import { matchByTotals, type ProductFileOption } from "@/lib/attribution-match";

/** Opens the CSV or Excel file in the browser and keeps its cells as text, first sheet only. */
async function readGrid(file: File): Promise<string[][]> {
  if (/\.xls$/i.test(file.name)) throw new Error("Old-style .xls files are not supported. Save it as .xlsx or CSV, or download it from Amazon again.");
  if (/\.xlsx$/i.test(file.name)) {
    const { read, utils } = await import("xlsx");
    const workbook = read(await file.arrayBuffer());
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    return sheet ? utils.sheet_to_json<string[]>(sheet, { header: 1, defval: "", raw: false }) : [];
  }
  const Papa = (await import("papaparse")).default;
  return Papa.parse<string[]>(await file.text(), { skipEmptyLines: "greedy" }).data;
}

/** The month `offset` months from this one as a form value ("2026-09" for last month, offset -1), on this computer's calendar. */
function monthValue(offset: number): string {
  const now = new Date();
  const month = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  return `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
}

/** A file too big for one upload ends with this error from Next.js; anything else is a file that would not open. */
function uploadError(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : "";
  if (text.includes("xls")) return text;
  if (/body|size|limit|413/i.test(text)) return "The file is too large to send in one go. Download a shorter date range from Amazon and upload each part.";
  return fallback;
}

type Brand = { id: string; name: string };

function BrandField({ brands, value, onChange, id }: { brands: Brand[]; value: string; onChange: (value: string) => void; id: string }) {
  if (brands.length < 2) return null;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Brand</Label>
      <NativeSelect id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose the brand</option>
        {brands.map((brand) => (
          <option key={brand.id} value={brand.id}>
            {brand.name}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

function FilePicker({ id, file, onFile }: { id: string; file: File | null; onFile: (file: File | null) => void }) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed border-border bg-surface px-4 py-3 hover:border-primary hover:bg-primary-faint">
      <FileSpreadsheet className="size-5 shrink-0 text-primary-text" strokeWidth={1.9} />
      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{file ? file.name : "Choose the CSV or Excel file"}</span>
      <input id={id} type="file" accept=".csv,.xlsx,.txt" className="sr-only" onChange={(event) => onFile(event.target.files?.[0] ?? null)} />
    </label>
  );
}

function ImportError({ text }: { text: string }) {
  return (
    <p role="alert" className="rounded-xl bg-danger-soft px-4 py-3 text-sm font-semibold text-danger-text">
      {text}
    </p>
  );
}

/** What the person downloaded from Amazon Attribution: each needs different questions before it is read. */
type AttributionKind = "summary" | "daily" | "products";

const KINDS: { value: AttributionKind; label: string; detail: string }[] = [
  { value: "summary", label: "Campaigns, or one campaign's ad groups", detail: "The Campaigns tab, or a campaign's Ad groups tab. No dates in the file." },
  { value: "products", label: "Products in one campaign", detail: "A campaign's Products tab: what each product sold. No dates and no campaign name in the file." },
  { value: "daily", label: "Daily Campaign report", detail: "A report with a Date column: it has its own dates, so there are none to type." },
];

const dollars = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The two date boxes for a file with no dates in it: the same dates the person picked in Amazon. */
function DatesField({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (value: string) => void; setTo: (value: string) => void }) {
  return (
    <fieldset className="grid gap-1.5 rounded-xl border bg-surface-2/60 p-3">
      <legend className="px-1 text-sm font-bold">Which dates did you pick in Amazon?</legend>
      <p className="text-xs text-muted-foreground">This file has no dates in it. Type the same first and last day that were chosen in Amazon before downloading, or the sales land on the wrong days.</p>
      <p className="text-xs font-semibold text-foreground">Got the file from someone else (the Amazon team)? Ask them which dates they chose. The date in the file name is usually the day it was downloaded, not the dates it covers.</p>
      <div className="grid grid-cols-2 gap-2">
        <div className="grid gap-1.5">
          <Label htmlFor="aa-from">First day</Label>
          <Input id="aa-from" type="date" required value={from} onChange={(event) => setFrom(event.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="aa-to">Last day</Label>
          <Input id="aa-to" type="date" required value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
        </div>
      </div>
    </fieldset>
  );
}

/**
 * The Amazon Attribution files from the Amazon Ads console, CSV or Excel: the Campaigns tab or a
 * campaign's Ad groups tab (summaries with no dates), a campaign's Products tab, or the daily
 * Campaign report. `productOptions` holds, per brand, the campaigns a Products file can belong to.
 */
export function AttributionUpload({ brands, productOptions }: { brands: Brand[]; productOptions: Record<string, ProductFileOption[]> }) {
  const router = useRouter();
  const [brand, setBrand] = useState(brands.length === 1 ? brands[0].id : "");
  const [kind, setKind] = useState<AttributionKind>("summary");
  const [file, setFile] = useState<File | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AttributionImportResult | null>(null);
  const [productsResult, setProductsResult] = useState<AttributionProductsImportResult | null>(null);
  // Products file: what it adds up to (read in the browser as soon as it is chosen) and the campaign picked for it.
  const [fileTotals, setFileTotals] = useState<{ products: number; purchases: number; productSales: number } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [campaign, setCampaign] = useState("");
  const [suggested, setSuggested] = useState<string | null>(null);
  // An Attribution file as read in the browser: whether it is one campaign's Ad groups (so the person says which
  // campaign), and a note when the file did not fit the choice made above (the choice is then switched).
  const [adGroupFile, setAdGroupFile] = useState(false);
  const [parent, setParent] = useState("");
  const [switched, setSwitched] = useState<string | null>(null);
  const options = productOptions[brand] ?? [];

  /** Reads an Attribution file at once: daily or not decides the choice above, and an Ad groups file asks for its campaign. */
  async function readShape(chosen: File | null, current: AttributionKind) {
    setAdGroupFile(false);
    setSwitched(null);
    if (!chosen || current === "products") return;
    try {
      const read = readAttributionReport(compactGrid(await readGrid(chosen), "attribution"));
      if (!read.ok) return;
      if (current === "daily" && !read.daily) {
        setKind("summary");
        setSwitched(`This file has no Date column, so the choice is now "Campaigns, or one campaign's ad groups": type the dates below.`);
      } else if (current === "summary" && read.daily) {
        setKind("daily");
        setSwitched('This file has its own Date column, so the choice is now "Daily Campaign report": no dates to type.');
      }
      setAdGroupFile(!read.daily && read.level === "adGroup" && !read.rows.some((row) => row.campaign));
    } catch {
      // The upload itself says what is wrong with the file.
    }
  }

  /** Picks a campaign for the Products file; its upload's dates fill the date boxes when they are empty. */
  function choose(name: string, brandId = brand) {
    setCampaign(name);
    const option = (productOptions[brandId] ?? []).find((entry) => entry.name === name);
    if (option?.from && option.to) {
      setFrom((value) => value || option.from!);
      setTo((value) => value || option.to!);
    }
  }

  /** A Products file is read at once, so the campaign whose totals equal the file's can be suggested (never chosen for the person without showing it). */
  async function readProducts(chosen: File | null, brandId: string) {
    setFileTotals(null);
    setFileError(null);
    setSuggested(null);
    if (!chosen) return;
    try {
      const read = readAttributionProducts(compactGrid(await readGrid(chosen), "attributionProducts"));
      if (!read.ok) {
        setFileError(read.error);
        return;
      }
      setFileTotals({ products: read.rows.length, purchases: read.totals.purchases, productSales: read.totals.productSales });
      const match = matchByTotals(productOptions[brandId] ?? [], read.totals);
      setSuggested(match);
      if (match) choose(match, brandId);
    } catch (error) {
      setFileError(uploadError(error, "The file could not be opened. Upload it exactly as Amazon produced it."));
    }
  }

  function pickFile(chosen: File | null) {
    setFile(chosen);
    setResult(null);
    setProductsResult(null);
    if (kind === "products") void readProducts(chosen, brand);
    else void readShape(chosen, kind);
  }

  function pickKind(value: AttributionKind) {
    setKind(value);
    setResult(null);
    setProductsResult(null);
    if (value === "products") void readProducts(file, brand);
    else void readShape(file, value);
  }

  function pickBrand(value: string) {
    setBrand(value);
    setCampaign("");
    setParent("");
    if (kind === "products") void readProducts(file, value);
  }

  async function submit() {
    if (!file) return;
    setBusy(true);
    setResult(null);
    setProductsResult(null);
    try {
      if (kind === "products") {
        const rows = compactGrid(await readGrid(file), "attributionProducts");
        const outcome = await uploadAttributionProducts({ brandId: brand, rows, fileName: file.name, name: campaign, from, to });
        setProductsResult(outcome);
        if (outcome.ok) router.refresh();
        return;
      }
      // Only the header and the columns the portal reads are sent, so big exports fit in one upload.
      const rows = compactGrid(await readGrid(file), "attribution");
      const outcome = await uploadAttributionReport({ brandId: brand, rows, fileName: file.name, from: kind === "summary" ? from : "", to: kind === "summary" ? to : "", parent: kind === "summary" && adGroupFile ? parent : "" });
      setResult(outcome);
      if (outcome.ok) router.refresh();
    } catch (error) {
      const text = uploadError(error, "The file could not be opened. Upload it exactly as Amazon produced it.");
      if (kind === "products") setProductsResult({ ok: false, error: text });
      else setResult({ ok: false, error: text });
    } finally {
      setBusy(false);
    }
  }

  const needsDates = kind !== "daily";
  const needsParent = kind === "summary" && adGroupFile;
  const ready = Boolean(file) && (brands.length < 2 || Boolean(brand)) && (!needsDates || (Boolean(from) && Boolean(to))) && (kind !== "products" || (Boolean(campaign) && !fileError)) && (!needsParent || Boolean(parent));

  return (
    <div className="grid gap-3">
      <BrandField brands={brands} value={brand} onChange={pickBrand} id="aa-brand" />
      <fieldset className="grid gap-1.5">
        <legend className="mb-1 text-sm font-bold">What did you download?</legend>
        {KINDS.map((option) => (
          <label key={option.value} className={cn("flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2", kind === option.value ? "border-primary bg-primary-faint" : "border-border")}>
            <input type="radio" name="aa-kind" value={option.value} checked={kind === option.value} onChange={() => pickKind(option.value)} className="mt-1 accent-primary" />
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{option.label}</span>
              <span className="block text-xs text-muted-foreground">{option.detail}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <FilePicker id="aa-file" file={file} onFile={pickFile} />
      {switched ? <p className="text-xs font-semibold text-foreground">{switched}</p> : null}
      {needsParent ? (
        <div className="grid gap-1.5">
          <Label htmlFor="aa-parent">This is one campaign&apos;s Ad groups. Which campaign?</Label>
          <NativeSelect id="aa-parent" value={parent} onChange={(event) => setParent(event.target.value)} disabled={brands.length > 1 && !brand}>
            <option value="">Choose the campaign</option>
            {options.map((option) => (
              <option key={option.name} value={option.name}>
                {option.name}
                {option.creator ? ` (${option.creator})` : ""}
              </option>
            ))}
          </NativeSelect>
          <p className="text-xs text-muted-foreground">The file does not say. Knowing it stops a campaign and its own ad groups from both counting the same sales.</p>
          {options.length === 0 && (brands.length < 2 || brand) ? <p className="text-xs text-muted-foreground">No campaigns to choose yet: upload the Campaigns tab first.</p> : null}
        </div>
      ) : null}
      {kind === "products" ? (
        <div className="grid gap-1.5">
          {fileError ? <ImportError text={fileError} /> : null}
          {fileTotals ? (
            <p className="text-xs text-muted-foreground">
              This file: {fileTotals.products} {fileTotals.products === 1 ? "product" : "products"}, {fileTotals.purchases} {fileTotals.purchases === 1 ? "order" : "orders"}, {dollars(fileTotals.productSales)} sales.
            </p>
          ) : null}
          <Label htmlFor="aa-campaign">Which campaign is this file from?</Label>
          <NativeSelect id="aa-campaign" value={campaign} onChange={(event) => choose(event.target.value)} disabled={brands.length > 1 && !brand}>
            <option value="">Choose the campaign</option>
            {options.map((option) => (
              <option key={option.name} value={option.name}>
                {option.name}
                {option.creator ? ` (${option.creator})` : ""}
                {option.purchases !== null ? ` · ${option.purchases} orders, ${dollars(option.productSales ?? 0)}` : ""}
              </option>
            ))}
          </NativeSelect>
          {suggested && campaign === suggested ? (
            <p className="text-xs font-semibold text-success-text">Picked &quot;{suggested}&quot; because its orders and sales in the last Campaigns upload are the same as this file&apos;s. Check it is the right one.</p>
          ) : fileTotals && options.length > 0 && !suggested ? (
            <p className="text-xs text-muted-foreground">No campaign in the last Campaigns upload has exactly this file&apos;s orders and sales, so choose it yourself.</p>
          ) : null}
          {options.length === 0 && (brands.length < 2 || brand) ? <p className="text-xs text-muted-foreground">No campaigns to choose yet: upload the Campaigns tab first, or link a name to a creator.</p> : null}
        </div>
      ) : null}
      {needsDates ? <DatesField from={from} to={to} setFrom={setFrom} setTo={setTo} /> : null}
      <Button onClick={submit} disabled={busy || !ready}>
        {busy ? "Reading..." : kind === "products" ? "Import products" : "Import Attribution file"}
      </Button>
      {result ? (
        result.ok ? (
          <div role="status" className="rounded-xl bg-success-soft px-4 py-3 text-sm text-success-text">
            <p className="font-bold">
              {result.level === "campaign" ? "Campaigns file" : "Ad groups file"}: {result.matchedRows} of {result.rows} {result.level === "campaign" ? "campaigns" : "ad groups"} matched to {result.creators} {result.creators === 1 ? "creator" : "creators"} ({result.from} to {result.to}).
            </p>
            {result.noData > 0 || result.merged > 0 || result.otherCampaigns > 0 ? (
              <p className="mt-1 text-xs text-foreground">
                {result.noData > 0 ? `${result.noData} had no data in Amazon (left out, not counted as zero). ` : ""}
                {result.merged > 0 ? `${result.merged} listed again under the same name (added together). ` : ""}
                {result.otherCampaigns > 0 ? `${result.otherCampaigns} marked Not a creator (added up apart).` : ""}
              </p>
            ) : null}
            {result.trimmed > 0 ? (
              <p className="mt-1 text-xs text-foreground">
                An earlier upload also covered some of these dates: {result.trimmed} earlier {result.trimmed === 1 ? "total now counts" : "totals now count"} only for the days outside {result.from} to {result.to} (their share, spread evenly), so no day counts twice. If the earlier dates were wrong, remove that upload under Recent imports.
              </p>
            ) : null}
            {result.warning ? <p className="mt-2 text-xs font-semibold text-warning-text">{result.warning}</p> : null}
            {result.otherBrandRows > 0 ? (
              <p className="mt-1 text-xs text-foreground">
                {result.otherBrandRows} {result.otherBrandRows === 1 ? "row is" : "rows are"} {result.otherBrandName}&apos;s creators and {result.otherBrandRows === 1 ? "was" : "were"} left out: upload the same file under {result.otherBrandName} for {result.otherBrandRows === 1 ? "it" : "them"}.
              </p>
            ) : null}
            {result.unmatched.length > 0 ? (
              <p className="mt-2 text-xs text-foreground">
                {result.unmatched.length} {result.unmatched.length === 1 ? "name is" : "names are"} not matched to a creator yet. Link each one to a creator, or mark it Not a creator, in the list on this page: no need to upload again.
              </p>
            ) : null}
          </div>
        ) : (
          <ImportError text={result.error} />
        )
      ) : null}
      {productsResult ? (
        productsResult.ok ? (
          <div role="status" className="rounded-xl bg-success-soft px-4 py-3 text-sm text-success-text">
            <p className="font-bold">
              &quot;{productsResult.name}&quot; ({productsResult.from} to {productsResult.to}): {productsResult.products} products, {productsResult.purchases} orders, {dollars(productsResult.sales)} sales.
            </p>
            {productsResult.noData > 0 ? <p className="mt-1 text-xs text-foreground">{productsResult.noData} had no data in Amazon (left out).</p> : null}
            {productsResult.unmatched.length > 0 ? <p className="mt-1 text-xs text-foreground">Not in our product list: {productsResult.unmatched.join(", ")}</p> : null}
          </div>
        ) : (
          <ImportError text={productsResult.error} />
        )
      ) : null}
    </div>
  );
}

/** One month of Seller Central's Business Report (Detail Page Sales and Traffic by Child Item). */
export function BusinessUpload({ brands }: { brands: Brand[] }) {
  const router = useRouter();
  const [brand, setBrand] = useState(brands.length === 1 ? brands[0].id : "");
  const [file, setFile] = useState<File | null>(null);
  const [month, setMonth] = useState(() => monthValue(-1));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BusinessImportResult | null>(null);

  async function submit() {
    if (!file) return;
    setBusy(true);
    setResult(null);
    try {
      const rows = compactGrid(await readGrid(file), "business");
      const outcome = await uploadBusinessReport({ brandId: brand, rows, fileName: file.name, month });
      setResult(outcome);
      if (outcome.ok) router.refresh();
    } catch (error) {
      setResult({ ok: false, error: uploadError(error, "The file could not be opened. Upload the CSV exactly as Seller Central produced it.") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3">
      <BrandField brands={brands} value={brand} onChange={setBrand} id="br-brand" />
      <FilePicker id="br-file" file={file} onFile={setFile} />
      <div className="grid gap-1.5">
        <Label htmlFor="br-month">Month the file covers</Label>
        <Input id="br-month" type="month" value={month} max={monthValue(0)} onChange={(event) => setMonth(event.target.value)} />
      </div>
      <Button onClick={submit} disabled={busy || !file || !month || (brands.length > 1 && !brand)}>
        {busy ? "Reading..." : "Import Business Report"}
      </Button>
      {result ? (
        result.ok ? (
          <div role="status" className="rounded-xl bg-success-soft px-4 py-3 text-sm text-success-text">
            <p className="font-bold">
              {result.month}: {result.products} products, {result.units.toLocaleString("en-US")} units, ${result.sales.toLocaleString("en-US", { minimumFractionDigits: 2 })} sales.
            </p>
            {result.unmatched.length > 0 ? <p className="mt-1 text-xs text-foreground">Not in the catalogue: {result.unmatched.join(", ")}</p> : null}
            {result.otherBrandRows > 0 ? (
              <p className="mt-1 text-xs text-foreground">
                {result.otherBrandRows} {result.otherBrandRows === 1 ? "product is" : "products are"} {result.otherBrandName}&apos;s and {result.otherBrandRows === 1 ? "was" : "were"} left out: upload the same file under {result.otherBrandName} for {result.otherBrandRows === 1 ? "it" : "them"}.
              </p>
            ) : null}
          </div>
        ) : (
          <ImportError text={result.error} />
        )
      ) : null}
    </div>
  );
}

/** Takes one Attribution upload back out (Recent imports), after the person confirms: for a file uploaded with the wrong dates or choice. */
export function RemoveUploadButton({ importId, label }: { importId: string; label: string }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!asking) {
    return (
      <Button type="button" variant="ghost" size="sm" onClick={() => setAsking(true)}>
        Remove
      </Button>
    );
  }
  return (
    <span className="flex w-full flex-wrap items-center gap-2 text-xs">
      <span className="min-w-0 flex-1 text-foreground">
        Take {label} out of the reports? Its figures go. Figures it replaced from earlier uploads do not come back: upload those files again if you need them.
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          const outcome = await removeAttributionUpload(importId);
          setBusy(false);
          if (!outcome.ok) {
            setError(outcome.error);
            return;
          }
          router.refresh();
        }}
      >
        {busy ? "Removing..." : "Yes, remove it"}
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>
        Keep it
      </Button>
      {error ? (
        <span role="alert" className="w-full font-semibold text-danger-text">
          {error}
        </span>
      ) : null}
    </span>
  );
}
