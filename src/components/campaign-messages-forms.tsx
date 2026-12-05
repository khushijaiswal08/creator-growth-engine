"use client";

import type { TemplatePurpose } from "@prisma/client";
import { cn } from "cn";
import { useActionState } from "react";
import { addFeaturedProducts, saveCampaignTemplate } from "@/actions/campaign-messages";
import { FormError } from "@/components/form-error";
import { NativeSelect } from "@/components/native-select";
import { SubmitButton } from "@/components/submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { usePreservedForm } from "@/components/use-preserved-form";
import { MAX_FEATURED } from "@/lib/campaign-messages";
import { PURPOSE_LABELS } from "@/lib/template";

/** The paste box for a campaign's products, with a line-by-line report of what happened. */
export function FeaturedProductsForm({ campaignId, full }: { campaignId: string; full: boolean }) {
  const [state, action] = useActionState(addFeaturedProducts, null);
  return (
    <form action={action} className="grid gap-2">
      <input type="hidden" name="campaignId" value={campaignId} />
      <Label htmlFor="featured-links">Paste Amazon links or ASINs, one per line</Label>
      {full ? <p className="text-xs text-muted-foreground">The list is full ({MAX_FEATURED} products). Remove one to add more.</p> : null}
      <Textarea id="featured-links" name="links" rows={3} placeholder={"https://www.amazon.com/dp/B0...\nB0..."} className="text-sm" disabled={full} />
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton size="sm" pendingLabel="Adding..." disabled={full}>
          Add
        </SubmitButton>
        {state?.message ? (
          <p role="status" className="text-sm text-muted-foreground">
            {state.message}
          </p>
        ) : null}
      </div>
      <FormError state={state} />
      {state?.lines && state.lines.length > 0 ? (
        <ul className="grid gap-1 text-sm">
          {state.lines.map((item, index) => (
            <li key={index} className="flex min-w-0 gap-2">
              <span className="max-w-[16rem] shrink-0 truncate font-mono text-xs leading-5 text-muted-foreground" title={item.line}>
                {item.line}
              </span>
              <span className={cn(item.tone === "ok" && "text-success-text", item.tone === "warn" && "text-warning-text", item.tone === "bad" && "text-destructive")}>{item.text}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}

/** Edits one of a campaign's own messages, or adds a campaign-only one when no template is given. */
export function CampaignTemplateForm({
  campaignId,
  template,
}: {
  campaignId: string;
  template?: { id: string; name: string; purpose: TemplatePurpose; body: string };
}) {
  const { state, onSubmit, pending } = usePreservedForm(saveCampaignTemplate);
  const key = template?.id ?? "new";
  return (
    <form onSubmit={onSubmit} className="grid gap-3 pt-3">
      <input type="hidden" name="campaignId" value={campaignId} />
      {template ? <input type="hidden" name="id" value={template.id} /> : null}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <div className="grid gap-1.5">
          <Label htmlFor={`ctpl-name-${key}`}>Name</Label>
          <Input id={`ctpl-name-${key}`} name="name" required maxLength={80} defaultValue={template?.name} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`ctpl-purpose-${key}`}>Used for</Label>
          <NativeSelect id={`ctpl-purpose-${key}`} name="purpose" defaultValue={template?.purpose ?? "first"}>
            {(Object.keys(PURPOSE_LABELS) as TemplatePurpose[]).map((purpose) => (
              <option key={purpose} value={purpose}>
                {PURPOSE_LABELS[purpose]}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`ctpl-body-${key}`}>Message</Label>
        <Textarea id={`ctpl-body-${key}`} name="body" required rows={8} defaultValue={template?.body} className="text-sm" />
      </div>
      <FormError state={state} />
      <div className="flex items-center justify-end gap-3">
        {state?.message ? (
          <p role="status" className="text-sm text-muted-foreground">
            {state.message}
          </p>
        ) : null}
        <SubmitButton size="sm" pending={pending} pendingLabel="Saving..." variant={template ? "default" : "action"}>
          {template ? "Save" : "Add message"}
        </SubmitButton>
      </div>
    </form>
  );
}
