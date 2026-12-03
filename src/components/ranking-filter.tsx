"use client";

import { cn } from "cn";
import { Filter, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDismiss } from "@/components/use-dismiss";
import { withQuery } from "@/lib/query-string";
import type { PanelControl, PanelGroup } from "@/lib/ranking";

type Draft = Record<string, string | string[]>;

/** The current choices of every control, keyed by the address bar name. */
function draftFrom(groups: PanelGroup[]): Draft {
  const draft: Draft = {};
  for (const group of groups) {
    for (const control of group.controls) {
      if (control.kind === "select") draft[control.param] = control.value;
      else if (control.kind === "checks") draft[control.param] = control.values;
      else {
        draft.min = control.min;
        draft.max = control.max;
      }
    }
  }
  return draft;
}

/** The default of every control: nothing chosen. */
function clearedDraft(groups: PanelGroup[]): Draft {
  const draft: Draft = {};
  for (const group of groups) {
    for (const control of group.controls) {
      if (control.kind === "select") draft[control.param] = "";
      else if (control.kind === "checks") draft[control.param] = [];
      else {
        draft.min = "";
        draft.max = "";
      }
    }
  }
  return draft;
}

const isOn = (control: PanelControl, draft: Draft) => {
  if (control.kind === "followers") return Boolean(draft.min || draft.max);
  const value = draft[control.param];
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
};

/**
 * The "Filter" button on the Creator ranking: every filter in one panel (a pop-over on a laptop, a bottom
 * sheet on a phone). Nothing changes until Apply, which puts the choices in the address bar (lists
 * comma-joined) so the server filters, the CSV follows and a copied link opens the same view.
 */
export function RankingFilter({ groups, active, keep, path }: { groups: PanelGroup[]; active: number; keep: Record<string, string | undefined>; path: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(true);
  const applied = draftFrom(groups);
  const [draft, setDraft] = useState<Draft>(applied);
  // Bumped by Clear all, so the size picker forgets a Custom choice too.
  const [round, setRound] = useState(0);
  const box = useDismiss(open, setOpen, false);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const panel = useRef<HTMLFormElement>(null);

  // Opening moves the keyboard into the panel: its first choice.
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>("summary, select, input")?.focus();
  }, [open]);

  function toggle() {
    if (!open) {
      // Start from what the page shows, not from an earlier half-made choice.
      setDraft(draftFrom(groups));
      setWide(window.matchMedia("(min-width: 768px)").matches);
    }
    setOpen(!open);
  }

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function apply(event: React.FormEvent) {
    event.preventDefault();
    const query: Record<string, string | undefined> = { ...keep };
    for (const [key, value] of Object.entries(draft)) query[key] = (Array.isArray(value) ? value.join(",") : value) || undefined;
    setOpen(false);
    router.push(withQuery(path, query));
  }

  const set = (param: string, value: string | string[]) => setDraft((current) => ({ ...current, [param]: value }));

  return (
    <>
      <div
        ref={box}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation();
            close();
          }
        }}
      >
        <Button
          ref={button}
          type="button"
          variant="outline"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={toggle}
          className={cn("w-full max-md:h-11 md:w-auto", active > 0 && "border-primary text-primary-text")}
        >
          <Filter className="size-4" strokeWidth={2} />
          Filter{active > 0 ? ` (${active})` : ""}
        </Button>
        {open ? (
          <form
            ref={panel}
            id={panelId}
            role="dialog"
            aria-label="Filters"
            onSubmit={apply}
            className={cn(
              "z-50 flex flex-col border bg-surface shadow-lg",
              "max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:max-h-[85vh] max-md:rounded-t-2xl",
              "md:absolute md:top-full md:left-0 md:mt-2 md:max-h-[70vh] md:w-[min(44rem,100%)] md:rounded-2xl",
            )}
          >
            <div className="flex items-center justify-between border-b px-4 py-2 md:hidden">
              <span className="font-bold">Filters</span>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Close filters" onClick={close} className="size-11">
                <X className="size-5" />
              </Button>
            </div>
            <div key={round} className="min-h-0 flex-1 overflow-y-auto p-4 md:columns-2 md:gap-6">
              {groups.map((group) => {
                const on = group.controls.filter((control) => isOn(control, draft)).length;
                // Open on a laptop, and on a phone for groups that already had a choice applied. It goes by what the page shows, not the draft, so a group never snaps shut while being edited.
                const startOpen = wide || group.controls.some((control) => isOn(control, applied));
                return (
                  <details key={group.title} className="disclosure mb-4 break-inside-avoid" open={startOpen || undefined}>
                    <summary className="mb-2 min-h-11 cursor-pointer md:min-h-0">
                      <span className="text-xs font-bold tracking-[0.04em] text-foreground uppercase">{group.title}</span>
                      {on > 0 ? <span className="text-xs font-semibold text-primary-text">({on} on)</span> : null}
                    </summary>
                    <div className="grid gap-3">
                      {group.controls.map((control) => (
                        <Control key={control.kind === "followers" ? "followers" : control.param} control={control} draft={draft} set={set} />
                      ))}
                    </div>
                  </details>
                );
              })}
            </div>
            <div className="grid grid-cols-2 gap-2 border-t p-3 md:flex md:justify-between">
              <Button type="button" variant="ghost" className="max-md:h-11" onClick={() => {
                  setDraft(clearedDraft(groups));
                  setRound((value) => value + 1);
                }}
              >
                Clear all
              </Button>
              <Button type="submit" variant="action" className="max-md:h-11">
                Apply
              </Button>
            </div>
          </form>
        ) : null}
      </div>
      {/* The dimmed page behind the bottom sheet on a phone; a tap on it closes the sheet (it sits outside the box). */}
      {open ? <div aria-hidden className="fixed inset-0 z-40 bg-black/30 md:hidden" /> : null}
    </>
  );
}

function Control({ control, draft, set }: { control: PanelControl; draft: Draft; set: (param: string, value: string | string[]) => void }) {
  const id = useId();
  const help = control.help ? <p className="text-xs text-muted-foreground">{control.help}</p> : null;

  if (control.kind === "select") {
    const value = (draft[control.param] as string | undefined) ?? "";
    return (
      <div className="grid gap-1">
        <label htmlFor={id} className="text-sm font-semibold">
          {control.label}
        </label>
        <NativeSelect id={id} value={value} disabled={Boolean(control.disabledNote)} onChange={(event) => set(control.param, event.target.value)}>
          {control.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </NativeSelect>
        {control.disabledNote ? <p className="text-xs font-medium text-muted-foreground">{control.disabledNote}</p> : help}
      </div>
    );
  }

  if (control.kind === "checks") {
    const values = (draft[control.param] as string[] | undefined) ?? [];
    return (
      <fieldset className="grid gap-0.5">
        <legend className="mb-1 text-sm font-semibold">{control.label}</legend>
        {control.options.map((option) => (
          <label key={option.value} className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm md:min-h-8">
            <input
              type="checkbox"
              className="size-4"
              checked={values.includes(option.value)}
              onChange={(event) => set(control.param, event.target.checked ? [...values, option.value] : values.filter((value) => value !== option.value))}
            />
            {option.label}
          </label>
        ))}
        {help}
      </fieldset>
    );
  }

  return <FollowersControl control={control} draft={draft} set={set} />;
}

/** Size bands that fill From and To, or Custom with the two boxes. */
function FollowersControl({ control, draft, set }: { control: Extract<PanelControl, { kind: "followers" }>; draft: Draft; set: (param: string, value: string) => void }) {
  const id = useId();
  const min = (draft.min as string | undefined) ?? "";
  const max = (draft.max as string | undefined) ?? "";
  const matched = control.bands.find((band) => band.min === min && band.max === max);
  const [custom, setCustom] = useState(!matched && Boolean(min || max));
  const band = custom ? "custom" : (matched?.value ?? (min || max ? "custom" : ""));

  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-sm font-semibold">
        {control.label}
      </label>
      <NativeSelect
        id={id}
        value={band}
        onChange={(event) => {
          const choice = event.target.value;
          if (choice === "custom") {
            setCustom(true);
            return;
          }
          setCustom(false);
          const picked = control.bands.find((entry) => entry.value === choice);
          set("min", picked?.min ?? "");
          set("max", picked?.max ?? "");
        }}
      >
        <option value="">Any size (default)</option>
        {control.bands.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {entry.label}
          </option>
        ))}
        <option value="custom">Custom...</option>
      </NativeSelect>
      {band === "custom" ? (
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1 text-xs text-muted-foreground">
            From
            <Input type="number" inputMode="numeric" min={0} step={1000} value={min} onChange={(event) => set("min", event.target.value)} className="h-9 max-md:h-11" />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            To
            <Input type="number" inputMode="numeric" min={0} step={1000} value={max} onChange={(event) => set("max", event.target.value)} className="h-9 max-md:h-11" />
          </label>
        </div>
      ) : null}
      {control.help ? <p className="text-xs text-muted-foreground">{control.help}</p> : null}
    </div>
  );
}
