"use client";

import { withBase } from "@/lib/base-path";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { Button } from "@/components/ui/button";
import { sortChoiceHref } from "@/lib/query-string";

/** Set when a choice is sent: the selects remount with the new address, and this one takes the focus back. */
let focusAfterSort: string | null = null;

/**
 * "Sort by" and "Order" as two selects that apply at once (the Creators list). With the JavaScript loaded a
 * choice moves to the new address in place (no full reload), and the keyboard focus comes back to the select
 * just used, so Order can follow Sort by without a trip through the page. A new Sort by always opens in its
 * normal order (biggest, newest or A first): the old Order belonged to the old sort. The page number is never
 * kept, so a new sort goes back to page 1.
 *
 * Without the JavaScript it is a plain GET form with a Sort button; `keep` (every other choice) rides along as
 * hidden fields. The page gives it a key from the address, so the selects show the new choice after it loads.
 */
export function SortSelects({
  path,
  keep,
  sort,
  defaultSort,
  reversed,
  groups,
  orderWords,
  idPrefix,
}: {
  path: string;
  keep: Record<string, string | undefined>;
  sort: string;
  defaultSort: string;
  reversed: boolean;
  groups: { label: string; options: { value: string; label: string }[] }[];
  orderWords: { normal: string; reversed: string };
  idPrefix: string;
}) {
  const router = useRouter();
  const sortId = `${idPrefix}-sort`;
  const dirId = `${idPrefix}-dir`;

  useEffect(() => {
    if (focusAfterSort) {
      document.getElementById(focusAfterSort)?.focus();
      focusAfterSort = null;
    }
  }, []);

  function send(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next = { sort: String(form.get("sort") ?? defaultSort), dir: String(form.get("dir") ?? "") };
    focusAfterSort = next.sort !== sort ? sortId : dirId;
    router.push(sortChoiceHref(path, keep, { sort, defaultSort }, next), { scroll: false });
  }

  return (
    <form method="get" action={withBase(path)} onSubmit={send} className="col-span-2 grid gap-2 md:flex md:items-end">
      {Object.entries(keep).map(([name, value]) => (value && name !== "page" ? <input key={name} type="hidden" name={name} value={value} /> : null))}
      <label className="grid gap-1 text-xs text-muted-foreground">
        Sort by
        <AutoSubmitSelect id={sortId} name="sort" defaultValue={sort} className="md:w-56">
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          ))}
        </AutoSubmitSelect>
      </label>
      <label className="grid gap-1 text-xs text-muted-foreground">
        Order
        <AutoSubmitSelect id={dirId} name="dir" defaultValue={reversed ? "asc" : ""} className="md:w-60">
          <option value="">{orderWords.normal}</option>
          <option value="asc">{orderWords.reversed}</option>
        </AutoSubmitSelect>
      </label>
      <noscript>
        <Button type="submit" variant="outline">
          Sort
        </Button>
      </noscript>
    </form>
  );
}
