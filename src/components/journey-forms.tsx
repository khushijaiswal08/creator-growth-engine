"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { importTracking, updateGift } from "@/actions/gifts";
import { saveCampaignCreatorConnections, updateCampaignBrief } from "@/actions/campaigns";
import { addPost, runAutomationsNow, saveCampaignAutomation, setOfferedForList, syncProductsFromErp, uploadProducts } from "@/actions/journey";
import { logReply, readReplyText } from "@/actions/replies";
import { Cloud as RachnaCloud, RachnaPortrait, useRachna } from "@/components/rachna/rachna";
import { FormError } from "@/components/form-error";
import { NativeSelect } from "@/components/native-select";
import { SubmitButton } from "@/components/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { WarmthChip } from "@/components/warmth-chip";
import { LISTING_SHEET, readListingRows } from "@/lib/amazon-listing";
import { BRANDS } from "@/lib/brands";
import { MILESTONES } from "@/lib/rachna";
import type { FormState } from "@/lib/form";
import { TIMING_FIELDS } from "@/lib/next-action";
import { POST_FORMATS } from "@/lib/post-formats";
import { kindLabels } from "@/lib/product-kind";
import type { ProductListFilter } from "@/lib/product-list";
import { REPLY_CLASS_LABELS, REPLY_CLASSES, REPLY_OUTCOMES, type ReplyClass } from "@/lib/replies";
import { afterReplyLine, type Reading } from "@/lib/reply-reader";
import { CREATOR_STATUS_LABELS } from "@/lib/status";

function FormMessage({ state }: { state: FormState }) {
  if (!state?.message) return null;
  return (
    <p role="status" className="text-sm text-success-text">
      {state.message}
    </p>
  );
}

/**
 * Records what a creator replied. Paste the message and Rachna reads it: her
 * class is pre-selected, a fee pre-filled, the questions listed. The person
 * confirms; the class chosen decides the status and the next step.
 */
export function LogReplyForm({ campaignCreatorId }: { campaignCreatorId: string }) {
  const [state, action] = useActionState(logReply, null);
  const [replyClass, setReplyClass] = useState<ReplyClass | "">("");
  const [touched, setTouched] = useState(false);
  const [text, setText] = useState("");
  const [fee, setFee] = useState("");
  const [reading, setReading] = useState<Reading | null>(null);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const rachna = useRachna();
  const id = `reply-${campaignCreatorId}`;
  const readFor = useRef("");

  // A moment after the paste or typing stops, she reads it once.
  useEffect(() => {
    const trimmed = text.trim();
    if (trimmed.length < 8 || trimmed === readFor.current) return;
    const timer = window.setTimeout(() => {
      readFor.current = trimmed;
      setBusy(true);
      setReadError(null);
      readReplyText(campaignCreatorId, trimmed)
        .then((result) => {
          if (!result.ok) {
            setReadError(result.error);
            return;
          }
          setReading(result.reading);
          if (!touched && result.reading.sure) setReplyClass(result.reading.replyClass);
          if (result.reading.fee !== null && !fee) setFee(String(result.reading.fee));
        })
        .catch(() => setReadError("Rachna could not read that just now. Pick the class yourself."))
        .finally(() => setBusy(false));
    }, 700);
    return () => window.clearTimeout(timer);
  }, [text, campaignCreatorId, touched, fee]);

  // Once logged, one line from her about what comes next.
  useEffect(() => {
    if (!state?.message || !replyClass || !rachna) return;
    const line = afterReplyLine(replyClass);
    if (line) rachna.say({ ...line, anchor: null, kind: "nudge" });
    // Only when the save lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const suggested = reading?.sure && !touched && replyClass === reading.replyClass;

  return (
    <form action={action} className="grid gap-3">
      <input type="hidden" name="campaignCreatorId" value={campaignCreatorId} />
      {reading ? <input type="hidden" name="reading" value={JSON.stringify(reading)} /> : null}
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-text`}>What did they write? Paste it here</Label>
        <Textarea id={`${id}-text`} name="text" rows={4} maxLength={5000} value={text} onChange={(event) => setText(event.target.value)} placeholder="Paste the reply from Instagram, email or Amazon. Rachna reads it." />
      </div>
      {busy || reading || readError ? (
        <div className="rachna-home flex items-start gap-3" role="status" aria-live="polite">
          <RachnaPortrait pose={busy ? "think" : reading?.warmth === "hot" ? "cheer" : "point"} size={52} lively={busy} />
          <div className="min-w-0 flex-1">
            <RachnaCloud tail="left">{busy ? <p className="text-sm">Reading...</p> : readError ? <p className="text-sm">{readError}</p> : reading ? <ReadingWords reading={reading} /> : null}</RachnaCloud>
          </div>
        </div>
      ) : null}
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-class`} className="flex flex-wrap items-center gap-2">
          What did the creator say?
          {suggested ? <span className="chip border-transparent bg-primary-soft text-primary-text">Rachna&apos;s suggestion</span> : null}
        </Label>
        <NativeSelect
          id={`${id}-class`}
          name="replyClass"
          required
          value={replyClass}
          onChange={(event) => {
            setTouched(true);
            setReplyClass(event.target.value as ReplyClass | "");
          }}
        >
          <option value="">Choose</option>
          {REPLY_CLASSES.map((value) => (
            <option key={value} value={value}>
              {REPLY_CLASS_LABELS[value]}
            </option>
          ))}
        </NativeSelect>
        {replyClass ? <p className="text-xs text-muted-foreground">{REPLY_OUTCOMES[replyClass].explains}</p> : null}
      </div>
      {replyClass === "rate_requested" ? (
        <div className="grid gap-1.5 sm:max-w-48">
          <Label htmlFor={`${id}-fee`}>Fee asked (US dollars)</Label>
          <Input id={`${id}-fee`} name="requestedFee" type="number" min={0} step={1} value={fee} onChange={(event) => setFee(event.target.value)} />
        </div>
      ) : null}
      {replyClass === "maybe_later" ? (
        <div className="grid gap-1.5 sm:max-w-48">
          <Label htmlFor={`${id}-date`}>Get back in touch on</Label>
          <Input id={`${id}-date`} name="reengageAfter" type="date" />
          <p className="text-xs text-muted-foreground">Leave empty for 60 days from now.</p>
        </div>
      ) : null}
      {reading && reading.questions.length > 0 ? (
        <div className="grid gap-1">
          <p className="label">Questions to answer</p>
          <ul className="grid gap-1">
            {reading.questions.map((question) => (
              <li key={question} className="flex items-start gap-2 text-sm">
                <span aria-hidden className="mt-1 size-3.5 shrink-0 rounded border border-border-strong bg-surface" />
                {question}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <FormError state={state} />
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton pendingLabel="Saving...">Log reply</SubmitButton>
        <FormMessage state={state} />
        {replyClass && !state?.message ? <span className="ml-auto text-xs text-muted-foreground">Status will move to {CREATOR_STATUS_LABELS[REPLY_OUTCOMES[replyClass].status]}</span> : null}
      </div>
    </form>
  );
}

/** Rachna's reading in her cloud: warmth, class, confidence, her line and the questions. */
function ReadingWords({ reading }: { reading: Reading }) {
  return (
    <>
      <div className="mb-1.5 flex flex-wrap gap-1.5">
        {reading.warmth ? <WarmthChip warmth={reading.warmth} /> : null}
        {reading.sure ? <span className="chip border-transparent bg-primary-soft text-primary-text">{REPLY_CLASS_LABELS[reading.replyClass]}</span> : null}
        <span className="chip border-transparent bg-surface-2">Confidence {Math.round(reading.confidence * 100)}%</span>
      </div>
      <p className="text-sm">{reading.summary}</p>
      {reading.sure ? (
        <p className="mt-1 text-xs text-muted-foreground">
          I&apos;d file this as <b>{REPLY_CLASS_LABELS[reading.replyClass]}</b>. {REPLY_OUTCOMES[reading.replyClass].explains}
        </p>
      ) : null}
      <p className="mt-1 text-[11px] text-muted-foreground">{reading.reader === "claude" ? "Read by Claude." : "Read with built-in rules; Claude once the key is added."}</p>
    </>
  );
}

/** Order number, tracking and delivery for one gift order. Each field moves the creator on by itself. */
export function GiftTrackingForm({
  gift,
}: {
  gift: { id: string; orderNumber: string | null; carrier: string | null; trackingNumber: string | null; delivered: boolean };
}) {
  const [state, action] = useActionState(updateGift, null);

  return (
    <form action={action} className="grid gap-3">
      <input type="hidden" name="giftId" value={gift.id} />
      {/* Two fields side by side where both fit, the long tracking number on its own full row (30 Nov 2026). */}
      <div className="grid grid-cols-2 gap-3">
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          Amazon order number
          <Input name="orderNumber" defaultValue={gift.orderNumber ?? ""} />
        </label>
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          Carrier
          <Input name="carrier" defaultValue={gift.carrier ?? ""} placeholder="UPS, USPS..." />
        </label>
        <label className="col-span-2 grid min-w-0 gap-1.5 text-sm font-medium">
          Tracking number
          <Input name="trackingNumber" defaultValue={gift.trackingNumber ?? ""} placeholder="e.g. 1Z999AA10123456784" />
        </label>
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          Delivered on
          <Input name="deliveredAt" type="date" disabled={gift.delivered} />
        </label>
      </div>
      <label className="grid gap-1.5 text-sm font-medium">
        Shipping problem (leave empty if none)
        <Input name="problem" placeholder="e.g. returned to sender, wrong address" />
      </label>
      <FormError state={state} />
      <div className="flex items-center gap-3">
        <SubmitButton size="sm" pendingLabel="Saving...">
          Save order details
        </SubmitButton>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

const POST_CHECKS = [
  ["mentionsBrand", "Brand is tagged"],
  ["productShown", "Correct product is shown"],
  ["hasDisclosure", "Gifted / ad disclosure is there"],
  ["collabInvite", "Collab or partnership invite added"],
];

/** Records a creator's live post with the four checks a reviewer makes. Rachna cheers it, and the tenth post of all. */
export function AddPostForm({ campaignCreatorId, postsSoFar = 0 }: { campaignCreatorId: string; postsSoFar?: number }) {
  const [state, action] = useActionState(addPost, null);
  const id = `post-${campaignCreatorId}`;
  const rachna = useRachna();
  const celebrated = useRef(false);
  useEffect(() => {
    if (!state?.message || celebrated.current) return;
    celebrated.current = true;
    rachna?.nudge(campaignCreatorId, "content_posted");
    if (postsSoFar + 1 === 10) rachna?.milestone("posts:10", MILESTONES.tenthPost());
  }, [state, rachna, campaignCreatorId, postsSoFar]);

  return (
    <form action={action} className="grid gap-3">
      <input type="hidden" name="campaignCreatorId" value={campaignCreatorId} />
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-url`}>Link to the post</Label>
          <Input id={`${id}-url`} name="url" type="url" required placeholder="https://www.instagram.com/reel/..." />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-format`}>Kind</Label>
          <NativeSelect id={`${id}-format`} name="format" defaultValue="reel">
            {POST_FORMATS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {POST_CHECKS.map(([name, label]) => (
          <label key={name} className="flex items-center gap-1.5">
            <input type="checkbox" name={name} />
            {label}
          </label>
        ))}
      </div>
      <FormError state={state} />
      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Saving...">Record post</SubmitButton>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** Copies a creator's private selection link, for pasting into a message by hand. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          window.prompt("Copy this link:", text);
        }
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

export function RunAutomationsButton() {
  const [state, action] = useActionState(runAutomationsNow, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <SubmitButton size="xs" variant="ghost" pendingLabel="Checking...">Refresh</SubmitButton>
      <FormMessage state={state} />
    </form>
  );
}

/** The waiting periods for one campaign, and which product types creators may choose. On Settings for everyone, and on a campaign's Settings tab for admins. */
export function AutomationSettingsForm({
  campaignId,
  values,
  articles,
  chosenArticles,
}: {
  campaignId: string;
  values: Record<string, number>;
  articles: string[];
  chosenArticles: string[];
}) {
  const [state, action] = useActionState(saveCampaignAutomation, null);

  return (
    <form action={action} className="grid gap-4 p-4">
      <input type="hidden" name="campaignId" value={campaignId} />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {TIMING_FIELDS.map((timing) => (
          <label key={timing.name} className="grid content-between gap-1 text-sm">
            <span>{timing.label}</span>
            <Input name={timing.name} type="number" min={0} step={1} required defaultValue={values[timing.name]} className="w-24" />
          </label>
        ))}
      </div>
      {articles.length > 0 ? (
        <fieldset>
          <legend className="text-sm font-medium">Products creators may choose</legend>
          <p className="mb-2 text-xs text-muted-foreground">Tick none to offer every giftable product of this brand.</p>
          <div className="flex max-h-40 flex-wrap gap-x-5 gap-y-1 overflow-y-auto">
            {articles.map((article) => (
              <label key={article} className="flex items-center gap-1.5">
                <input type="checkbox" name="giftArticles" value={article} defaultChecked={kindLabels(chosenArticles).includes(article)} />
                {article}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <FormError state={state} />
      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Saving...">Save settings</SubmitButton>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** 7 Dec 2026: the "Amazon Creator Connections campaign" setting; whoever may change the campaign's timers may change it. */
export function CreatorConnectionsCampaignForm({ campaignId, on }: { campaignId: string; on: boolean }) {
  const [state, action] = useActionState(saveCampaignCreatorConnections, null);
  return (
    <form action={action} className="grid gap-3 p-4">
      <input type="hidden" name="campaignId" value={campaignId} />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="creatorConnections" value="on" defaultChecked={on} className="mt-1" />
        <span>
          Amazon Creator Connections campaign (Send message opens Amazon)
          <span className="block text-xs text-muted-foreground">
            Send message then copies the text and opens the brand&apos;s Creator Connections page, for every creator in this campaign.
          </span>
        </span>
      </label>
      <FormError state={state} />
      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Saving...">Save</SubmitButton>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** Admin only: the campaign brief and keywords, editable after the campaign was created (30 Nov 2026). */
export function CampaignBriefForm({ campaignId, brief, niche, avoid }: { campaignId: string; brief: string; niche: string[]; avoid: string[] }) {
  const [state, action] = useActionState(updateCampaignBrief, null);
  return (
    <form action={action} className="mt-3 grid max-w-3xl gap-3">
      <input type="hidden" name="campaignId" value={campaignId} />
      <div className="grid gap-1.5">
        <Label htmlFor={`brief-${campaignId}`}>Brief</Label>
        <Textarea id={`brief-${campaignId}`} name="brief" rows={4} maxLength={10000} required defaultValue={brief} />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={`niche-${campaignId}`}>Niche keywords</Label>
          <Input id={`niche-${campaignId}`} name="nicheKeywords" defaultValue={niche.join(", ")} placeholder="table linen, block print, home decor" />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`avoid-${campaignId}`}>Avoid (skip creators about these)</Label>
          <Input id={`avoid-${campaignId}`} name="negativeKeywords" defaultValue={avoid.join(", ")} placeholder="giveaway, wholesale" />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Separate keywords with commas. Discovery uses the niche keywords to find creators.</p>
      <FormError state={state} />
      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Saving...">Save brief and keywords</SubmitButton>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

function ImportNotes({ notes }: { notes?: string[] }) {
  if (!notes || notes.length === 0) return null;
  return (
    <ul className="list-disc pl-5 text-sm text-muted-foreground">
      {notes.map((note, index) => (
        <li key={index}>{note}</li>
      ))}
    </ul>
  );
}

/**
 * Opens Amazon's Category Listing Report in the browser and keeps only the
 * columns the portal uses. The workbook is several megabytes and hundreds of
 * columns wide; what is sent to the server is a small fraction of it.
 */
async function readListingReport(file: File) {
  const { read, utils } = await import("xlsx");
  const workbook = read(await file.arrayBuffer(), { sheets: LISTING_SHEET });
  const sheet = workbook.Sheets[LISTING_SHEET];
  if (!sheet) {
    return { error: `This Excel file has no "${LISTING_SHEET}" sheet, so it is not Amazon's Category Listing Report.` };
  }
  return readListingRows(utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "", raw: false }));
}

/** Admin: upload a product list, a stock refresh, or Amazon's Category Listing Report for one brand. */
export function ProductUploadForm() {
  const [report, dispatch, pending] = useActionState(uploadProducts, null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const file = formData.get("file");
    setReadError(null);

    if (file instanceof File && /\.xlsx$/i.test(file.name)) {
      setReading(true);
      try {
        const result = await readListingReport(file);
        if ("error" in result) {
          setReadError(result.error);
          return;
        }
        formData.delete("file");
        formData.set("listings", JSON.stringify(result.listings));
        formData.set("fileName", file.name);
      } catch {
        setReadError("The Excel file could not be opened. Download the report from Amazon again and upload it unchanged.");
        return;
      } finally {
        setReading(false);
      }
    } else if (file instanceof File && /\.xls$/i.test(file.name)) {
      setReadError("Old-style .xls files are not supported. Upload the .xlsx file Amazon produced, or a CSV file.");
      return;
    }
    startTransition(() => dispatch(formData));
  }

  const error = readError ?? report?.error;

  return (
    <form onSubmit={onSubmit} className="grid gap-4 p-5">
      <div className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="product-brand">Brand</Label>
          <NativeSelect id="product-brand" name="brandId" required defaultValue="">
            <option value="" disabled>
              Choose
            </option>
            {BRANDS.map((brand) => (
              <option key={brand.id} value={brand.id}>
                {brand.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="product-file">File from Amazon, or a CSV</Label>
          <Input id="product-file" name="file" type="file" accept=".xlsx,.csv,.txt,.tsv,text/csv,text/plain" required />
        </div>
      </div>
      {error ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-danger-soft px-3 py-2 text-danger-text">
          {error}
        </p>
      ) : null}
      {!error && report?.headline ? (
        <p role="status" className="rounded-md bg-success-soft px-3 py-2 text-success-text">
          {report.headline}
        </p>
      ) : null}
      {!error ? <ImportNotes notes={report?.notes} /> : null}
      <div>
        <SubmitButton variant="action" pending={reading || pending} pendingLabel={reading ? "Reading the file..." : "Importing..."}>
          Import products
        </SubmitButton>
      </div>
    </form>
  );
}

/** Admin: read the ERP's product list now instead of waiting for the hourly read. */
export function ErpSyncForm() {
  const [report, dispatch, pending] = useActionState(syncProductsFromErp, null);
  return (
    <form action={dispatch} className="grid gap-3 px-5 pb-5">
      {report?.error ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-danger-soft px-3 py-2 text-danger-text">
          {report.error}
        </p>
      ) : null}
      {!report?.error && report?.headline ? (
        <p role="status" className="rounded-md bg-success-soft px-3 py-2 text-success-text">
          {report.headline}
        </p>
      ) : null}
      {!report?.error ? <ImportNotes notes={report?.notes} /> : null}
      <div>
        <SubmitButton variant="outline" pending={pending} pendingLabel="Reading the ERP...">
          Sync now
        </SubmitButton>
      </div>
    </form>
  );
}

/** Admin: switch every product in the current search on or off for creators. */
export function OfferListForm({ filter, total }: { filter: ProductListFilter; total: number }) {
  const [state, action] = useActionState(setOfferedForList, null);
  const ask = (question: string) => (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!window.confirm(question)) event.preventDefault();
  };

  // After a switch the list can be empty (everything moved to another status); the result stays on screen.
  if (total === 0 && !state) return null;

  return (
    <form action={action} className="flex flex-wrap items-center gap-2 border-b bg-surface-2 px-4 py-2.5">
      <input type="hidden" name="q" value={filter.q} />
      <input type="hidden" name="brand" value={filter.brand} />
      <input type="hidden" name="view" value={filter.view} />
      {total > 0 ? (
        <>
          <span>
            All <strong className="tabular-nums">{total}</strong> in this list:
          </span>
          <Button type="submit" name="offered" value="yes" size="sm" onClick={ask(`Offer all ${total} products in this list to creators?`)}>
            Offer to creators
          </Button>
          <Button type="submit" name="offered" value="no" size="sm" onClick={ask(`Stop offering all ${total} products in this list to creators?`)}>
            Stop offering
          </Button>
        </>
      ) : null}
      {state?.error ? (
        <span role="alert" className="text-danger-text">
          {state.error}
        </span>
      ) : null}
      <FormMessage state={state} />
    </form>
  );
}

/** Paste or upload order numbers, tracking and delivery dates for many gift orders at once. */
export function TrackingImportForm() {
  const [report, action] = useActionState(importTracking, null);

  return (
    <form action={action} className="grid gap-3 pt-3">
      <div className="grid gap-1.5">
        <Label htmlFor="tracking-file">CSV file</Label>
        <Input id="tracking-file" name="file" type="file" accept=".csv,text/csv" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="tracking-pasted">Or paste rows</Label>
        <Textarea
          id="tracking-pasted"
          name="pasted"
          rows={4}
          className="font-mono text-xs"
          placeholder={"reference,order_number,carrier,tracking_number,delivered_date\nCGE-ABC123XYZ0,S01-1234567-1234567,UPS,1Z999...,2026-10-12"}
        />
      </div>
      {report?.error ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-danger-soft px-3 py-2 text-danger-text">
          {report.error}
        </p>
      ) : null}
      {report && !report.error ? (
        <p role="status" className="rounded-md bg-success-soft px-3 py-2 text-success-text">
          {report.updated} gift orders updated.
        </p>
      ) : null}
      <ImportNotes notes={report?.notes} />
      <div>
        <SubmitButton pendingLabel="Updating...">Update tracking</SubmitButton>
      </div>
    </form>
  );
}
