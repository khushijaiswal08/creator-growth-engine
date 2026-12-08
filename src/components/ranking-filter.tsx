"use client";

import { withBase } from "@/lib/base-path";
import { cn } from "cn";
import { Filter, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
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

/** The panel's usual id, also the address bar #hash that opens it before the page's JavaScript has loaded. */
const PANEL_ID = "ranking-filters";
const FOCUSABLE = "summary, select:not([disabled]), input:not([disabled]):not([type=hidden]), button:not([disabled]), a[href]";

/** Set by Apply: the panel remounts after the new address loads, and the new Filter button takes the focus back. */
let focusAfterApply = false;

/**
 * The "Filter" button on the Creator ranking and the Creators list: every filter in one panel (a pop-over on a laptop, a bottom
 * sheet on a phone). Nothing changes until Apply, which puts the choices in the address bar (lists
 * comma-joined) so the server filters, the CSV follows and a copied link opens the same view.
 *
 * Before the JavaScript loads (or without it) the button is a link to #<panelId>, which shows the panel
 * through CSS, and the panel is a plain GET form whose fields carry the address bar names, so it still works.
 * `keep` is what the panel does not change (sort, order, search); the page number is never kept, so applying
 * filters goes back to page 1. `clearLabel` names the panel's own reset, which clears the panel's choices only
 * (the Creators list calls it "Clear filters", as its chip row's "Clear all" also drops the search).
 */
export function RankingFilter({
  groups,
  active,
  keep,
  path,
  panelId = PANEL_ID,
  clearLabel = "Clear all",
}: {
  groups: PanelGroup[];
  active: number;
  keep: Record<string, string | undefined>;
  path: string;
  panelId?: string;
  clearLabel?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(true);
  const applied = draftFrom(groups);
  const [draft, setDraft] = useState<Draft>(applied);
  // Bumped by Clear all, so the size picker forgets a Custom choice too.
  const [round, setRound] = useState(0);
  const button = useRef<HTMLAnchorElement>(null);
  // A tap on the dimmed page closes the bottom sheet and hands the keyboard back to the button. On a laptop
  // the click goes where it was aimed, so the focus is left alone.
  const dismiss = useCallback(
    (value: boolean) => {
      setOpen(value);
      if (!value && !wide) button.current?.focus();
    },
    [wide],
  );
  const box = useDismiss(open, dismiss, false);
  const panel = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (focusAfterApply) {
      focusAfterApply = false;
      button.current?.focus();
    }
    // Opened through the #hash before the JavaScript loaded: carry on with it open, and drop the hash so CSS no longer holds it open.
    if (window.location.hash === `#${panelId}`) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      setWide(window.matchMedia("(min-width: 768px)").matches);
      setOpen(true);
    }
  }, [panelId]);

  // Opening moves the keyboard into the panel: its first choice.
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>("summary, select, input:not([type=hidden])")?.focus();
  }, [open]);

  // The bottom sheet covers the page on a phone: the page behind does not scroll with it.
  useEffect(() => {
    if (!open || wide) return;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = before;
    };
  }, [open, wide]);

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
    button.current?.focus();
    focusAfterApply = true;
    router.push(withQuery(path, query));
  }

  /** The phone sheet is modal: Tab and Shift+Tab go round inside it. */
  function trapTab(event: React.KeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Tab" || wide || !panel.current) return;
    const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((item) => item.getClientRects().length > 0);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const here = document.activeElement;
    if (event.shiftKey && (here === first || here === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && here === last) {
      event.preventDefault();
      first.focus();
    }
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
        onBlur={(event) => {
          // The pop-over on a laptop closes once the keyboard leaves it (Tab past Apply), instead of floating over the rows being read.
          const next = event.relatedTarget as Node | null;
          if (open && wide && next && !event.currentTarget.contains(next)) setOpen(false);
        }}
      >
        <Button asChild variant="outline" className={cn("w-full max-md:h-11 md:w-auto", active > 0 && "border-primary text-primary-text")}>
          <a
            ref={button}
            href={`#${panelId}`}
            role="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={(event) => {
              event.preventDefault();
              toggle();
            }}
            onKeyDown={(event) => {
              // A link answers only Enter; as a button it answers Space too.
              if (event.key === " ") {
                event.preventDefault();
                toggle();
              }
            }}
          >
            <Filter className="size-4" strokeWidth={2} />
            Filter{active > 0 ? ` (${active})` : ""}
          </a>
        </Button>
        {/* Always in the page (hidden while closed) so it works as a plain GET form before the JavaScript loads. */}
        <form
          ref={panel}
          id={panelId}
          role="dialog"
          aria-label="Filters"
          aria-modal={open && !wide ? true : undefined}
          method="get"
          action={withBase(path)}
          // Focusable, so a click on blank space inside keeps the focus in the panel and Escape still closes it.
          tabIndex={-1}
          onSubmit={apply}
          onKeyDown={trapTab}
          className={cn(
            "z-50 flex-col border bg-surface shadow-lg outline-none",
            open ? "flex" : "hidden target:flex",
            "max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:max-h-[85vh] max-md:rounded-t-2xl",
            "md:absolute md:top-full md:left-0 md:mt-2 md:max-h-[70vh] md:w-[min(44rem,100%)] md:rounded-2xl",
          )}
        >
            {Object.entries(keep).map(([name, value]) => (value ? <input key={name} type="hidden" name={name} value={value} /> : null))}
            <div className="flex items-center justify-between border-b px-4 py-2 md:hidden">
              <span className="font-bold">Filters</span>
              {/* A link to the page without the #hash, so it also closes the panel before the JavaScript loads. */}
              <Button asChild variant="ghost" size="icon-sm" className="size-11">
                <a
                  href="#"
                  role="button"
                  aria-label="Close filters"
                  onClick={(event) => {
                    event.preventDefault();
                    close();
                  }}
                >
                  <X className="size-5" />
                </a>
              </Button>
            </div>
            <div key={round} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 md:columns-2 md:gap-6">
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
                {clearLabel}
              </Button>
              <Button type="submit" variant="action" className="max-md:h-11">
                Apply
              </Button>
            </div>
        </form>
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
        <NativeSelect id={id} name={control.param} value={value} disabled={Boolean(control.disabledNote)} onChange={(event) => set(control.param, event.target.value)}>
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
              name={control.param}
              value={option.value}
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
        // Read only when the panel is sent without JavaScript: the address then names the band, not From and To.
        name="band"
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
            <Input type="number" inputMode="numeric" min={0} step={1000} name="min" value={min} onChange={(event) => set("min", event.target.value)} className="h-9 max-md:h-11" />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            To
            <Input type="number" inputMode="numeric" min={0} step={1000} name="max" value={max} onChange={(event) => set("max", event.target.value)} className="h-9 max-md:h-11" />
          </label>
        </div>
      ) : null}
      {control.help ? <p className="text-xs text-muted-foreground">{control.help}</p> : null}
    </div>
  );
}
