"use client";

import { cn } from "cn";
import { Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { saveAmazonCreatorDetails, saveConnectionsMonth, suggestConnectionsMatch } from "@/actions/creator-connections";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SuggestedMatch } from "@/lib/creator-connections";

type Brand = { id: string; name: string };
type Outcome = { ok: true; message: string } | { ok: false; error: string };

/** The month `offset` months from this one as a form value ("2026-10" for last month, offset -1). */
function monthValue(offset: number): string {
  const now = new Date();
  const month = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  return `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
}

function todayValue(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function Message({ outcome }: { outcome: Outcome | null }) {
  if (!outcome) return null;
  return outcome.ok ? (
    <p role="status" className="rounded-xl bg-success-soft px-4 py-3 text-sm font-semibold text-success-text">
      {outcome.message}
    </p>
  ) : (
    <p role="alert" className="rounded-xl bg-danger-soft px-4 py-3 text-sm font-semibold text-danger-text">
      {outcome.error}
    </p>
  );
}

/** "" while nobody has chosen, "none" for "not one of ours", else the creator's id. */
type Choice = string;

/**
 * One creator's month from Seller Central's Creator Connections page, typed
 * in by hand. The portal suggests which of our creators the Amazon name
 * belongs to; a person ticks the right one (or "none of these") before it
 * can be saved.
 */
export function ConnectionsMonthForm({ brands }: { brands: Brand[] }) {
  const router = useRouter();
  const [brand, setBrand] = useState(brands.length === 1 ? brands[0].id : "");
  const [month, setMonth] = useState(() => monthValue(-1));
  const [name, setName] = useState("");
  const [figures, setFigures] = useState({ clicks: "", orders: "", salesUsd: "", commissionUsd: "" });
  const [matches, setMatches] = useState<SuggestedMatch[] | null>(null);
  // The name the suggestions were found for: changing the name asks for a new search.
  const [searchedFor, setSearchedFor] = useState("");
  const [choice, setChoice] = useState<Choice>("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [finding, startFind] = useTransition();
  const [saving, startSave] = useTransition();
  const needsBrand = brands.length > 1 && !brand;
  const searched = matches !== null && searchedFor === name.trim();

  function find() {
    setOutcome(null);
    startFind(async () => {
      const result = await suggestConnectionsMatch({ brandId: brand, name });
      if (!result.ok) {
        setMatches(null);
        setOutcome(result);
        return;
      }
      setMatches(result.matches);
      setSearchedFor(name.trim());
      // A single exact match is ticked for the person to confirm; anything less waits for their choice.
      setChoice(result.matches.length > 0 && result.matches[0].score === 100 && result.matches[1]?.score !== 100 ? result.matches[0].influencerId : "");
    });
  }

  function save() {
    setOutcome(null);
    startSave(async () => {
      const result = await saveConnectionsMonth({ brandId: brand, month, amazonCreatorName: name, influencerId: choice === "none" ? null : choice, ...figures });
      setOutcome(result);
      if (result.ok) {
        setName("");
        setFigures({ clicks: "", orders: "", salesUsd: "", commissionUsd: "" });
        setMatches(null);
        setChoice("");
        router.refresh();
      }
    });
  }

  const figure = (key: keyof typeof figures, label: string, placeholder: string) => (
    <div className="grid gap-1.5">
      <Label htmlFor={`cc-${key}`}>{label}</Label>
      <Input id={`cc-${key}`} inputMode="decimal" placeholder={placeholder} value={figures[key]} onChange={(event) => setFigures({ ...figures, [key]: event.target.value })} />
    </div>
  );

  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {brands.length > 1 ? (
          <div className="grid gap-1.5">
            <Label htmlFor="cc-brand">Brand</Label>
            <NativeSelect
              id="cc-brand"
              value={brand}
              onChange={(event) => {
                setBrand(event.target.value);
                setMatches(null);
                setChoice("");
              }}
            >
              <option value="">Choose the brand</option>
              {brands.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <div className="grid gap-1.5">
          <Label htmlFor="cc-month">Month</Label>
          <Input id="cc-month" type="month" value={month} max={monthValue(0)} onChange={(event) => setMonth(event.target.value)} />
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="cc-name">Creator, as Amazon shows the name</Label>
        <div className="flex gap-2">
          <Input id="cc-name" maxLength={120} value={name} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => {
              if (event.key !== "Enter" || name.trim().length < 2 || needsBrand) return;
              event.preventDefault();
              find();
            }}
          />
          <Button type="button" variant="outline" onClick={find} disabled={finding || needsBrand || name.trim().length < 2}>
            <Search strokeWidth={2.4} />
            {finding ? "Finding..." : "Find match"}
          </Button>
        </div>
      </div>

      {searched ? (
        <fieldset className="grid gap-1.5 rounded-xl border px-3 py-2.5">
          <legend className="px-1 text-xs font-semibold text-muted-foreground">Which of our creators is this? Tick the right one.</legend>
          {matches.length === 0 ? <p className="text-sm text-muted-foreground">No creator of this brand has a name or handle like this.</p> : null}
          {matches.map((match) => (
            <label key={match.influencerId} className={cn("flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-surface-2", choice === match.influencerId && "bg-primary-faint")}>
              <input type="radio" name="cc-match" className="mt-1" checked={choice === match.influencerId} onChange={() => setChoice(match.influencerId)} />
              <span className="min-w-0">
                <span className="font-semibold">{match.name}</span>
                {match.handle ? <span className="text-muted-foreground"> · @{match.handle}</span> : null}
                <span className="block text-xs text-muted-foreground">{match.reason}</span>
              </span>
            </label>
          ))}
          <label className={cn("flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-surface-2", choice === "none" && "bg-primary-faint")}>
            <input type="radio" name="cc-match" className="mt-1" checked={choice === "none"} onChange={() => setChoice("none")} />
            <span>
              <span className="font-semibold">None of these</span>
              <span className="block text-xs text-muted-foreground">Keep the figures under the Amazon name only</span>
            </span>
          </label>
        </fieldset>
      ) : null}

      <div className="grid grid-cols-2 gap-3">
        {figure("clicks", "Clicks", "e.g. 240")}
        {figure("orders", "Orders", "e.g. 6")}
        {figure("salesUsd", "Sales ($)", "e.g. 310.50")}
        {figure("commissionUsd", "Commission ($)", "e.g. 31.05")}
      </div>
      <Button type="button" onClick={save} disabled={saving || needsBrand || !searched || choice === "" || !month}>
        {saving ? "Saving..." : "Save month"}
      </Button>
      {!searched && name.trim().length >= 2 ? <p className="text-xs text-muted-foreground">Press Find match and tick the right creator before saving.</p> : null}
      <Message outcome={outcome} />
    </div>
  );
}

/**
 * The creator's Amazon tier and average monthly sales on Amazon, with the
 * day they were checked. Leaving both empty clears them.
 */
export function AmazonCreatorForm({ influencerId, tier, gmvUsd, asOf, tierOptions }: { influencerId: string; tier: string | null; gmvUsd: number | null; asOf: string | null; tierOptions: string[] }) {
  const router = useRouter();
  const [values, setValues] = useState({ tier: tier ?? "", gmvUsd: gmvUsd === null ? "" : String(gmvUsd), asOf: asOf ?? todayValue() });
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [saving, startSave] = useTransition();

  function save(event: React.FormEvent) {
    event.preventDefault();
    setOutcome(null);
    startSave(async () => {
      const result = await saveAmazonCreatorDetails(influencerId, values);
      setOutcome(result);
      if (result.ok) router.refresh();
    });
  }

  return (
    <form onSubmit={save} className="grid gap-3 pt-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="amz-tier">Amazon tier</Label>
          <Input id="amz-tier" list="amz-tier-options" maxLength={40} placeholder="e.g. gold" value={values.tier} onChange={(event) => setValues({ ...values, tier: event.target.value })} />
          <datalist id="amz-tier-options">
            {tierOptions.map((option) => (
              <option key={option} value={option} />
            ))}
          </datalist>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="amz-gmv">Monthly sales on Amazon ($)</Label>
          <Input id="amz-gmv" inputMode="decimal" placeholder="e.g. 2500" value={values.gmvUsd} onChange={(event) => setValues({ ...values, gmvUsd: event.target.value })} />
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="amz-asof">As of (the day you checked)</Label>
        <Input id="amz-asof" type="date" max={todayValue()} value={values.asOf} onChange={(event) => setValues({ ...values, asOf: event.target.value })} />
      </div>
      <p className="text-xs text-muted-foreground">Leave the tier and sales empty to clear them.</p>
      <div className="flex flex-wrap items-center justify-end gap-3">
        <Message outcome={outcome} />
        <Button type="submit" disabled={saving}>
          {saving ? "Saving..." : "Save Amazon details"}
        </Button>
      </div>
    </form>
  );
}
