"use client";

import { Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { loadSelectionLinkAction, saveSelectionLinkAction } from "@/actions/campaign-creators";
import { NativeSelect } from "@/components/native-select";
import { ProductPhoto } from "@/components/product-photo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { LinkSettings } from "@/lib/selection-edit";

const LIMITS = [1, 2, 3, 4, 5];

/**
 * "Edit link" on a creator's page (10 Dec 2026, Yahika): how many pieces the creator may choose, and which products
 * their selection link offers. The creator keeps the same link, so after saving the team only has to say "your link is
 * updated". Nothing loads until the box is opened.
 */
export function SelectionLinkEditor({ campaignCreatorId, creatorName }: { campaignCreatorId: string; creatorName: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<LinkSettings | null>(null);
  const [limit, setLimit] = useState(1);
  const [own, setOwn] = useState(false);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [onlyTicked, setOnlyTicked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function show() {
    setOpen(true);
    setError(null);
    setSettings(null);
    startTransition(async () => {
      const loaded = await loadSelectionLinkAction(campaignCreatorId);
      if (!loaded) {
        setError("This creator is no longer in the campaign.");
        return;
      }
      setSettings(loaded);
      setLimit(loaded.limit);
      setOwn(loaded.productIds.length > 0);
      setTicked(new Set(loaded.productIds));
      setSearch("");
      setOnlyTicked(false);
    });
  }

  const shown = useMemo(() => {
    if (!settings) return [];
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return settings.products.filter((product) => {
      if (onlyTicked && !ticked.has(product.id)) return false;
      const text = `${product.label} ${product.listingName ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }, [settings, search, onlyTicked, ticked]);

  function toggle(id: string) {
    setTicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function save() {
    setError(null);
    startTransition(async () => {
      const result = await saveSelectionLinkAction(campaignCreatorId, limit, own ? [...ticked] : null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      router.refresh();
    });
  }

  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={show}>
        <Pencil className="size-3.5" />
        Edit selection link
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Edit {creatorName}&apos;s selection link</DialogTitle>
            <DialogDescription>The creator keeps the same link. After saving, tell them their link is updated.</DialogDescription>
          </DialogHeader>

          {!settings ? (
            <p className="text-sm text-muted-foreground">{error ?? "Loading the products..."}</p>
          ) : (
            <div className="grid gap-4">
              <div className="grid gap-1.5 sm:max-w-xs">
                <Label htmlFor="link-limit">Pieces they can choose</Label>
                <NativeSelect id="link-limit" value={String(limit)} onChange={(event) => setLimit(Number(event.target.value))}>
                  {LIMITS.map((value) => (
                    <option key={value} value={value}>
                      {value === 1 ? "1 piece" : `Up to ${value} pieces`}
                    </option>
                  ))}
                </NativeSelect>
              </div>

              <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-semibold">Products on the link</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name="link-products" checked={!own} onChange={() => setOwn(false)} />
                  The campaign&apos;s products{settings.campaignProducts > 0 ? ` (${settings.campaignProducts})` : " (every product of its types)"}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name="link-products" checked={own} onChange={() => setOwn(true)} />
                  Choose products for this creator{own ? ` (${ticked.size} ticked)` : ""}
                </label>
              </fieldset>

              {own ? (
                <div className="grid gap-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search, for example: ruffle blue" aria-label="Search products" className="min-w-0 flex-1" />
                    <label className="flex items-center gap-1.5 text-sm">
                      <input type="checkbox" checked={onlyTicked} onChange={(event) => setOnlyTicked(event.target.checked)} />
                      Only ticked
                    </label>
                  </div>
                  <ul className="grid max-h-[22rem] gap-1 overflow-y-auto rounded-lg border bg-surface-2 p-1.5" aria-label="Products">
                    {shown.slice(0, 300).map((product) => (
                      <li key={product.id}>
                        <label className="flex cursor-pointer items-center gap-3 rounded-md bg-surface p-1.5 hover:bg-primary-faint">
                          <input type="checkbox" checked={ticked.has(product.id)} onChange={() => toggle(product.id)} />
                          <ProductPhoto url={product.imageUrl} size={40} className="size-10 shrink-0 rounded" />
                          <span className="grid min-w-0 text-sm">
                            <span className="truncate font-semibold">{product.label}</span>
                            {product.listingName ? <span className="truncate text-xs text-muted-foreground">{product.listingName}</span> : null}
                          </span>
                        </label>
                      </li>
                    ))}
                    {shown.length === 0 ? <li className="px-2 py-6 text-center text-sm text-muted-foreground">Nothing matches. Try a shorter word.</li> : null}
                    {shown.length > 300 ? <li className="px-2 py-2 text-center text-xs text-muted-foreground">Showing 300 of {shown.length}. Search to narrow the list.</li> : null}
                  </ul>
                </div>
              ) : null}
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" variant="action" onClick={save} disabled={!settings || pending || (own && ticked.size === 0)}>
              {pending && settings ? "Saving..." : "Save link"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
