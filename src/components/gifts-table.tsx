"use client";

import type { GiftOrderStatus } from "@prisma/client";
import { cn } from "cn";
import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { approveGiftItems, decideGift, markDelivered } from "@/actions/gifts";
import { SendToAmazon } from "@/components/send-to-amazon";
import { SendToErp } from "@/components/send-to-erp";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { useRachna } from "@/components/rachna/rachna";
import { EditAddressButton } from "@/components/gift-entry";
import { GiftTrackingForm } from "@/components/journey-forms";
import { NoticeText, type Notice } from "@/components/notice-text";
import { ProductPhoto } from "@/components/product-photo";
import { Pill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { MILESTONES } from "@/lib/rachna";
import { toggled } from "@/lib/form";
import { formatShortDay } from "@/lib/format";
import { GIFT_STATUS_LABELS, GIFT_STATUS_TONES, OPEN_GIFT_STATUSES } from "@/lib/gifts";
import { describeProduct } from "@/lib/product-list";
import { kindLabel } from "@/lib/product-kind";
import { trackingUrl } from "@/lib/tracking";

export type GiftRow = {
  id: string;
  reference: string;
  status: GiftOrderStatus;
  quantity: number;
  createdAt: Date;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  orderNumber: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  trackingStatus: string | null;
  approvalNote: string | null;
  creatorNote: string | null;
  shipName: string;
  address1: string;
  address2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone: string | null;
  product: { title: string; color: string | null; size: string | null; sku: string; amazonUrl: string | null; price: number | null; imageUrl: string | null; stock: number | null };
  /** The gift's products after the first one (gifts with several products, from 19 Nov 2026). */
  extraItems: { label: string; sku: string; quantity: number }[];
  creator: { id: string; name: string };
  campaign: string;
  /** The creator's campaign link, for Rachna's nudge after a delivery. */
  campaignCreatorId: string;
  /** The campaign's arrival-check timer, in days. */
  arrivalCheckDays: number;
  /** True when no gift in this campaign has been delivered yet: delivering this one is a milestone. */
  firstDeliveryInCampaign: boolean;
  amazon: { enabled: boolean; sentAt: Date | null; status: string | null; error: string | null; trackingLink: string | null };
  /** The company ERP: a Content Creators order made from this gift. */
  erp: { enabled: boolean; sentAt: Date | null; url: string | null; error: string | null };
  /** Every item of the gift and a person's decision on it: true Approve, false Don't approve, null not decided (28 Nov 2026). */
  items: { id: string; label: string; sku: string; quantity: number; price: number | null; imageUrl: string | null; approved: boolean | null }[];
};

/**
 * The approval checklist (28 Nov 2026: no automatic rules). Each item gets Approve or Don't approve;
 * saving needs a decision on every item and at least one approved. Only approved items go to the ERP
 * and Amazon. Once decided, the list shows what was approved.
 */
function ItemChecklist({ order, onDone }: { order: GiftRow; onDone: (message: string) => void }) {
  const [decisions, setDecisions] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const waiting = order.status === "needs_approval";
  const decided = order.items.filter((item) => typeof decisions[item.id] === "boolean").length;
  const approvedCount = order.items.filter((item) => decisions[item.id] === true).length;
  const set = (id: string, value: boolean) => {
    setError(null);
    setDecisions((current) => ({ ...current, [id]: value }));
  };

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <p className="label">{waiting ? `Items to approve (${order.items.length})` : "Items"}</p>
        {waiting && order.items.length > 1 ? (
          <button type="button" className="link text-xs" onClick={() => setDecisions(Object.fromEntries(order.items.map((item) => [item.id, true])))}>
            Approve all
          </button>
        ) : null}
      </div>
      <ul className="grid gap-2">
        {order.items.map((item) => {
          const choice = waiting ? decisions[item.id] : item.approved;
          return (
            <li key={item.id} className={cn("grid gap-2 rounded-xl border p-2.5", choice === true && "border-success-text/40 bg-success-soft", choice === false && "border-destructive/30 bg-danger-soft")}>
              <div className="flex items-start gap-2.5">
                <ProductPhoto url={item.imageUrl} size={48} className="size-12 shrink-0 rounded-md" />
                <div className="min-w-0 text-sm">
                  <p className="font-semibold leading-snug">
                    {item.label}
                    {item.quantity > 1 ? ` × ${item.quantity}` : ""}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    SKU {item.sku}
                    {item.price !== null ? ` · $${item.price.toFixed(2)}` : ""}
                  </p>
                </div>
              </div>
              {waiting ? (
                <div className="grid grid-cols-2 gap-2" role="group" aria-label={`Decision for ${item.label}`}>
                  <Button type="button" size="sm" variant={choice === true ? "action" : "outline"} aria-pressed={choice === true} onClick={() => set(item.id, true)}>
                    Approve
                  </Button>
                  <Button type="button" size="sm" variant={choice === false ? "destructive" : "outline"} aria-pressed={choice === false} onClick={() => set(item.id, false)}>
                    Don&apos;t approve
                  </Button>
                </div>
              ) : (
                <p className={cn("text-xs font-bold", item.approved === false ? "text-danger-text" : "text-success-text")}>
                  {order.status === "cancelled" ? "Cancelled" : item.approved === false ? "✗ Not approved: not sent" : "✓ Approved"}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {waiting ? (
        <div className="mt-3 grid gap-2">
          {error ? (
            <p role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          ) : null}
          <Button
            type="button"
            variant="action"
            disabled={saving || decided < order.items.length}
            onClick={() =>
              startSaving(async () => {
                const result = await approveGiftItems(order.id, decisions);
                if (!result.ok) setError(result.message);
                else onDone(result.message);
              })
            }
          >
            {saving ? "Saving..." : decided < order.items.length ? `Decide every item (${decided} of ${order.items.length})` : `Save: approve ${approvedCount} of ${order.items.length}`}
          </Button>
          <p className="text-xs text-muted-foreground">Only the approved items go to the ERP and Amazon. If none should go, cancel the gift instead.</p>
        </div>
      ) : null}
    </div>
  );
}

/** Statuses whose parcel can be marked delivered. */
const DELIVERABLE: ReadonlySet<GiftOrderStatus> = new Set(["ordered", "shipped", "exception"]);

function addressOf(order: GiftRow): string {
  return [order.shipName, order.address1, order.address2, order.city, [order.state, order.postalCode].filter(Boolean).join(" "), order.country].filter(Boolean).join(", ");
}

/**
 * One row per gift order, checkboxes for bulk work, and a drawer on the right
 * with everything about the chosen order: product, address, the item checklist
 * a person approves, tracking and the buttons. Addresses arrive already decrypted from
 * the page, which is signed in and brand scoped.
 */
export function GiftsTable({
  orders,
  sort,
  footer,
  openCreator = null,
}: {
  orders: GiftRow[];
  sort: { value: string; options: Record<string, string>; status: GiftOrderStatus | null };
  footer: string;
  /** A creator whose gift opens straight away (Approve on Home), by their campaign link. */
  openCreator?: string | null;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(() => orders.find((order) => order.campaignCreatorId === openCreator)?.id ?? null);
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<Notice | null>(null);
  const rachna = useRachna();
  const open = orders.find((order) => order.id === openId) ?? null;

  // Parcels marked delivered on this screen show as Delivered at once (30 Nov 2026: the button took 5-6 seconds,
  // waiting for the whole page to be rebuilt twice); the saving and the page refresh happen behind it.
  const [deliveredNow, setDeliveredNow] = useState<Set<string>>(new Set());
  const statusOf = (order: GiftRow): GiftOrderStatus => (deliveredNow.has(order.id) ? "delivered" : order.status);

  /** Marks a parcel delivered, then lets Rachna say what comes next (and cheer the campaign's first delivery). */
  function deliver(order: GiftRow) {
    setDeliveredNow((current) => new Set(current).add(order.id));
    setNotice({ text: `${order.creator.name}: marked delivered.`, refused: false });
    if (order.firstDeliveryInCampaign) rachna?.milestone(`first-delivery:${order.campaign}`, MILESTONES.firstDelivery(order.campaign));
    rachna?.nudge(order.campaignCreatorId, "content_expected", { arrivalDays: order.arrivalCheckDays });
    // The action's answer already carries the refreshed page: no second refresh.
    markDelivered(order.id).catch(() => {
      setDeliveredNow((current) => {
        const next = new Set(current);
        next.delete(order.id);
        return next;
      });
      setNotice({ text: `${order.creator.name}: could not mark delivered. Try again.`, refused: true });
    });
  }

  const chosen = orders.filter((order) => selected.has(order.id));
  const cancellable = chosen.filter((order) => OPEN_GIFT_STATUSES.has(order.status));

  /** Runs an action; a text it returns (Amazon refusing a cancel, say) replaces the usual notice. */
  function run(label: string, work: () => Promise<unknown>) {
    startTransition(async () => {
      const said = await work();
      setSelected(new Set());
      setNotice(typeof said === "string" && said ? { text: said, refused: true } : { text: label, refused: false });
      router.refresh();
    });
  }

  async function copyAddresses(rows: GiftRow[]) {
    const text = rows.map((order) => `${order.reference}\t${addressOf(order)}${order.phone ? `\t${order.phone}` : ""}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ text: `${rows.length === 1 ? "Address" : `${rows.length} addresses`} copied.`, refused: false });
    } catch {
      window.prompt("Copy these addresses:", text);
    }
  }

  return (
    <div className="flex items-start gap-5">
      <section id="gifts-table" className="card min-w-0 flex-1 overflow-hidden">
        <div className={cn("flex min-h-14 flex-wrap items-center gap-2 border-b px-5 py-2.5", selected.size > 0 ? "bg-primary-faint" : "bg-surface")}>
          {selected.size > 0 ? (
            <>
              <span className="mr-1 text-sm font-bold">{selected.size} selected</span>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => copyAddresses(chosen)}>
                Copy addresses
              </Button>
              {cancellable.length > 0 ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={pending}
                  onClick={() => {
                    if (window.confirm(`Cancel ${cancellable.length === 1 ? "this order" : `${cancellable.length} orders`}? The creator will not receive the gift.`)) {
                      run(`${cancellable.length} cancelled.`, async () => {
                        const refused: string[] = [];
                        for (const order of cancellable) {
                          const said = await decideGift(order.id, "cancel");
                          if (said) refused.push(`${order.reference}: ${said}`);
                        }
                        return refused.join(" ");
                      });
                    }
                  }}
                >
                  Cancel {cancellable.length}
                </Button>
              ) : null}
              <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </>
          ) : (
            <span className="text-sm font-bold">
              {orders.length} {orders.length === 1 ? "order" : "orders"}
            </span>
          )}
          {notice ? <NoticeText notice={notice} className="text-xs" /> : null}
          <form method="get" className="ml-auto flex items-center gap-2 text-[13px] font-semibold text-muted-foreground">
            {sort.status ? <input type="hidden" name="status" value={sort.status} /> : null}
            <label htmlFor="gift-sort">Sort</label>
            <select id="gift-sort" name="sort" defaultValue={sort.value} onChange={(event) => event.currentTarget.form?.requestSubmit()} className="h-9 rounded-xl border border-border-strong bg-surface px-3 text-[13px] font-bold text-foreground outline-none focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-ring/20">
              {Object.entries(sort.options).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </form>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-[#f8f9fb] dark:bg-surface-2 text-[11.5px] font-bold tracking-[0.06em] whitespace-nowrap text-muted-foreground uppercase">
                <th className="w-9 py-3 pr-1 pl-5 text-left">
                  <input
                    type="checkbox"
                    aria-label="Select all orders"
                    checked={orders.length > 0 && selected.size === orders.length}
                    onChange={(event) => setSelected(event.target.checked ? new Set(orders.map((order) => order.id)) : new Set())}
                  />
                </th>
                <th className="px-3 py-3 text-left first:pl-5 last:pr-5">Creator</th>
                <th className="px-3 py-3 text-left first:pl-5 last:pr-5 max-md:hidden">Product</th>
                <th className="px-3 py-3 text-left first:pl-5 last:pr-5 max-md:hidden">Status</th>
                <th className={cn("px-3 py-3 text-left first:pl-5 last:pr-5 max-lg:hidden", open && "hidden")}>Chosen</th>
                <th className={cn("px-3 py-3 text-left first:pl-5 last:pr-5 max-md:hidden", open && "hidden")}>Tracking</th>
                <th className="px-3 py-3 text-left first:pl-5 last:pr-5 max-lg:hidden">Items</th>
                <th className="py-3 pr-5 pl-3" />
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center font-medium text-muted-foreground">
                    No gift orders here. They appear when a creator uses their product selection link.
                  </td>
                </tr>
              ) : (
                orders.map((order) => {
                  const stamp = order.deliveredAt ?? order.shippedAt;
                  return (
                    <tr
                      key={order.id}
                      onClick={() => setOpenId(order.id)}
                      data-rachna-point={order.status === "needs_approval" ? `Approve: ${order.creator.name}` : order.status === "shipped" ? `Check the parcel: ${order.creator.name}` : undefined}
                      className={cn("cursor-pointer border-t border-[#f1f3f6] transition-colors hover:bg-[#fbfbfc] dark:border-border dark:hover:bg-surface-2", (openId === order.id || selected.has(order.id)) && "bg-primary-faint hover:bg-primary-faint dark:hover:bg-primary-faint")}
                    >
                      <td className="py-3.5 pr-1 pl-5" onClick={(event) => event.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select the order for ${order.creator.name}`} checked={selected.has(order.id)} onChange={() => setSelected((current) => toggled(current, order.id))} />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="flex items-center gap-3">
                          <Avatar name={order.creator.name} className="size-9 text-xs max-md:hidden" />
                          <div className="min-w-0">
                            <CreatorName id={order.creator.id} name={order.creator.name} className="font-bold hover:text-primary-text" />
                            <div className="truncate text-xs font-medium text-muted-foreground max-md:hidden">{order.campaign}</div>
                            <div className="truncate text-xs font-medium text-muted-foreground md:hidden">
                              {kindLabel(order.product.title)}
                              {order.extraItems.length > 0 ? ` + ${order.extraItems.length} more` : ""}
                            </div>
                            <div className="mt-1.5 md:hidden">
                              <Pill tone={GIFT_STATUS_TONES[statusOf(order)]}>{GIFT_STATUS_LABELS[statusOf(order)]}</Pill>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3.5 max-md:hidden">
                        <div className="font-semibold">
                          {[kindLabel(order.product.title), order.product.color].filter(Boolean).join(", ")}
                          {order.quantity > 1 ? ` × ${order.quantity}` : ""}
                        </div>
                        <div className="text-xs font-medium whitespace-nowrap text-muted-foreground">
                          {order.product.sku}
                          {order.product.price !== null ? ` · $${order.product.price.toFixed(2)}` : ""}
                          {order.extraItems.length > 0 ? ` · + ${order.extraItems.length} more` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-3.5 max-md:hidden">
                        <Pill tone={GIFT_STATUS_TONES[statusOf(order)]}>{GIFT_STATUS_LABELS[statusOf(order)]}</Pill>
                        {stamp ? <div className="mt-1 text-xs font-medium text-muted-foreground">{formatShortDay(stamp)}</div> : null}
                      </td>
                      {/* With the panel open, the date and tracking (shown in the panel) step aside so the rest stays in view. */}
                      <td className={cn("px-3 py-3.5 whitespace-nowrap text-muted-foreground max-lg:hidden", open && "hidden")}>{formatShortDay(order.createdAt)}</td>
                      <td className={cn("px-3 py-3.5 max-md:hidden", open && "hidden")}>
                        {order.trackingNumber ? (
                          <>
                            <a href={trackingUrl(order.carrier, order.trackingNumber)} target="_blank" rel="noopener noreferrer" className="link" onClick={(event) => event.stopPropagation()}>
                              {order.carrier ? `${order.carrier} · ` : ""}
                              {order.trackingNumber.length > 14 ? `${order.trackingNumber.slice(0, 8)}…${order.trackingNumber.slice(-4)}` : order.trackingNumber}
                            </a>
                            {order.trackingStatus ? <div className="text-xs text-muted-foreground">{order.trackingStatus}</div> : null}
                          </>
                        ) : order.status === "approved" ? (
                          <span className="text-xs text-muted-foreground">In the next Amazon file</span>
                        ) : order.status === "needs_approval" ? (
                          <span className="text-xs text-muted-foreground">Not ordered yet</span>
                        ) : (
                          <span className="text-xs text-muted-foreground">{order.orderNumber ? `Amazon ${order.orderNumber}` : "–"}</span>
                        )}
                      </td>
                      <td className="px-3 py-3.5 max-lg:hidden">
                        {order.status === "needs_approval" ? (
                          <Pill tone="warning">
                            {order.items.length} to approve
                          </Pill>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {order.status === "cancelled" ? "–" : `${order.items.filter((item) => item.approved !== false).length} of ${order.items.length} approved`}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 pr-5 pl-3 text-right">
                        {order.status === "needs_approval" ? (
                          <Button size="sm" variant="action" onClick={(event) => { event.stopPropagation(); setOpenId(order.id); }}>
                            Review items
                          </Button>
                        ) : DELIVERABLE.has(statusOf(order)) ? (
                          <Button size="sm" variant="outline" disabled={pending} onClick={(event) => { event.stopPropagation(); deliver(order); }}>
                            Mark delivered
                          </Button>
                        ) : (
                          <Button size="sm" variant="outline" onClick={(event) => { event.stopPropagation(); setOpenId(order.id); }}>
                            Open
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {footer ? <div className="border-t px-5 py-3 text-xs font-medium text-muted-foreground">{footer}</div> : null}
      </section>

      {open ? (
        <aside
          aria-label="Order details"
          className="card fixed inset-x-0 bottom-0 z-40 max-h-[90vh] overflow-y-auto rounded-b-none shadow-lg lg:sticky lg:top-[4.5rem] lg:inset-auto lg:z-auto lg:max-h-[calc(100vh-5.5rem)] lg:w-[460px] lg:shrink-0 lg:rounded-2xl lg:shadow-[var(--shadow-card)]"
        >
          <div className="flex items-center gap-3 border-b px-5 py-4">
            <Avatar name={open.creator.name} />
            <div className="min-w-0 flex-1">
              <CreatorName id={open.creator.id} name={open.creator.name} className="font-bold hover:text-primary-text" />
              <div className="truncate text-xs text-muted-foreground">
                {open.campaign} · {open.reference}
              </div>
            </div>
            <Pill tone={GIFT_STATUS_TONES[open.status]}>{GIFT_STATUS_LABELS[open.status]}</Pill>
            <button type="button" aria-label="Close details" onClick={() => setOpenId(null)} className="flex size-8 items-center justify-center rounded-[10px] border text-muted-foreground hover:bg-surface-2 hover:text-foreground">
              <X className="size-4" />
            </button>
          </div>

          <div className="grid gap-5 p-5">
            {open.status === "needs_approval" ? (
              open.creatorNote ? <p className="text-sm text-muted-foreground">Creator&apos;s note: {open.creatorNote}</p> : null
            ) : (
            <div className="flex items-start gap-3">
              <ProductPhoto url={open.product.imageUrl} size={56} className="size-14 shrink-0 rounded-md" />
              <div className="min-w-0 text-sm">
                <p className="font-semibold">
                  {describeProduct(open.product)}
                  {open.quantity > 1 ? ` × ${open.quantity}` : ""}
                </p>
                <p className="text-xs text-muted-foreground">
                  SKU {open.product.sku}
                  {open.product.price !== null ? ` · $${open.product.price.toFixed(2)}` : ""}
                  {open.product.stock !== null ? ` · ${open.product.stock} in stock` : ""}
                  {open.product.amazonUrl ? (
                    <>
                      {" · "}
                      <a className="link" href={open.product.amazonUrl} target="_blank" rel="noopener noreferrer">
                        Amazon
                      </a>
                    </>
                  ) : null}
                </p>
                {open.extraItems.length > 0 ? (
                  <ul className="mt-2 grid gap-1 text-xs">
                    {open.extraItems.map((item) => (
                      <li key={item.sku}>
                        <span className="font-semibold">{item.label}</span>
                        {item.quantity > 1 ? ` × ${item.quantity}` : ""}
                        <span className="text-muted-foreground"> · SKU {item.sku}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {open.creatorNote ? <p className="mt-1 text-xs text-muted-foreground">Creator&apos;s note: {open.creatorNote}</p> : null}
                {open.orderNumber ? <p className="mt-1 text-xs text-muted-foreground">Amazon order {open.orderNumber}</p> : null}
              </div>
            </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="label">Ship to</p>
                {/* Until the order leaves for the ERP or Amazon, a typo or a wrong state can be fixed here. */}
                {(open.status === "needs_approval" || open.status === "approved") && !open.erp.sentAt && !open.amazon.sentAt ? (
                  <EditAddressButton
                    key={`address-${open.id}`}
                    giftId={open.id}
                    address={{ shipName: open.shipName, address1: open.address1, address2: open.address2, city: open.city, state: open.state, postalCode: open.postalCode, country: open.country, phone: open.phone }}
                  />
                ) : null}
              </div>
              <p className="text-sm">
                {open.shipName}
                <br />
                {open.address1}
                {open.address2 ? (
                  <>
                    <br />
                    {open.address2}
                  </>
                ) : null}
                <br />
                {open.city}, {open.state} {open.postalCode}
                <br />
                {open.country}
                {open.phone ? (
                  <>
                    <br />
                    <span className="text-muted-foreground">Phone {open.phone}</span>
                  </>
                ) : null}
              </p>
              <Button size="sm" variant="outline" className="mt-2" onClick={() => copyAddresses([open])}>
                Copy address
              </Button>
            </div>

            <ItemChecklist
              key={`items-${open.id}-${open.status}`}
              order={open}
              onDone={(message) => {
                setNotice({ text: message, refused: false });
                router.refresh();
              }}
            />

            {open.erp.enabled && (open.status === "approved" || open.erp.sentAt) ? <SendToErp key={`erp-${open.id}`} gift={{ id: open.id, reference: open.reference, giftStatus: open.status, sentAt: open.erp.sentAt, url: open.erp.url, error: open.erp.error }} /> : null}
            {open.amazon.enabled && (open.status === "approved" || open.amazon.sentAt) ? <SendToAmazon key={open.id} gift={{ id: open.id, reference: open.reference, giftStatus: open.status, sentAt: open.amazon.sentAt, amazonStatus: open.amazon.status, error: open.amazon.error }} /> : null}

            {open.status !== "needs_approval" && open.status !== "cancelled" ? (
              <div>
                <p className="label mb-1.5">Tracking</p>
                {open.trackingStatus && open.status === "exception" ? <p className="mb-2 text-sm text-danger-text">{open.trackingStatus}</p> : null}
                <GiftTrackingForm gift={{ id: open.id, orderNumber: open.orderNumber, carrier: open.carrier, trackingNumber: open.trackingNumber, delivered: open.status === "delivered" }} />
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2 border-t pt-4">
              {DELIVERABLE.has(statusOf(open)) ? (
                <Button variant="outline" disabled={pending} onClick={() => deliver(open)}>
                  Mark delivered today
                </Button>
              ) : null}
              {open.trackingNumber ? (
                <Button asChild variant="outline">
                  <a href={open.amazon.trackingLink ?? trackingUrl(open.carrier, open.trackingNumber)} target="_blank" rel="noopener noreferrer">
                    Track parcel
                  </a>
                </Button>
              ) : null}
              {OPEN_GIFT_STATUSES.has(open.status) ? (
                <Button
                  variant="destructive"
                  disabled={pending}
                  onClick={() => {
                    if (window.confirm("Cancel this order? The creator will not receive the gift.")) run("Cancelled.", () => decideGift(open.id, "cancel"));
                  }}
                >
                  Cancel
                </Button>
              ) : null}
            </div>
            {open.status === "needs_approval" ? (
              <p className="text-xs text-muted-foreground">
                {open.amazon.enabled ? "After approving, send it to the ERP or Amazon from here." : "After approving, create the order in the ERP from here, or it goes in the next Amazon file."}
              </p>
            ) : null}
          </div>
        </aside>
      ) : null}
    </div>
  );
}
