"use client";

import type { CreatorStatus, TemplatePurpose } from "@prisma/client";
import { createContext, useContext, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { checkMessageAllowed, logOutboundMessage, productsForMessage, type MessageAllowed, type MessageProduct } from "@/actions/messages";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { mergeTemplates } from "@/lib/campaign-messages";
import { defaultDestination, destinationsFor, mailtoFor, pickTemplate, type Destination, type MessageTarget } from "@/lib/channels";
import { messageUrl } from "@/lib/profile-url";
import { PRE_CONTACT_STATUSES } from "@/lib/status";
import { fillTemplate, firstName, remainingPlaceholders } from "@/lib/template";

/** campaignId is set on a campaign's own message (it comes with the server check); pages pass general templates only. */
type MessageTemplate = { id: string; name: string; purpose: TemplatePurpose; body: string; campaignId?: string | null; replacesId?: string | null };

const OpenComposer = createContext<((target: MessageTarget) => void) | null>(null);

/** For buttons that are not the standard MessageButton: opens the composer of the nearest MessageComposer. */
export function useOpenComposer(): ((target: MessageTarget) => void) | null {
  return useContext(OpenComposer);
}

const PRODUCT_KEY = "cge:last-product";
/** The Product type dropdown's last choice: type the product in your own words. */
const OTHER_PRODUCT = "__other__";

// Where the fix is when these stay empty: the team would not guess it from the placeholder alone.
const UNFILLED_HINTS: Record<string, string> = {
  campaign_products: "Add in-stock products on this campaign's Messages tab.",
  store_link: "Add the brand's Amazon store page in Settings.",
};

function readLastProduct(): string {
  try {
    return window.localStorage.getItem(PRODUCT_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveLastProduct(value: string) {
  try {
    window.localStorage.setItem(PRODUCT_KEY, value);
  } catch {
    // Storage can be unavailable (private window); the field just starts empty next time.
  }
}

/**
 * Wrap a table in this once; every MessageButton inside opens the same dialog.
 * Keeps the template list out of each row.
 */
export function MessageComposer({
  templates,
  senderName,
  children,
}: {
  templates: MessageTemplate[];
  senderName: string;
  children: React.ReactNode;
}) {
  const [target, setTarget] = useState<MessageTarget | null>(null);

  return (
    <OpenComposer.Provider value={setTarget}>
      {children}
      <Dialog open={target !== null} onOpenChange={(open) => !open && setTarget(null)}>
        {target ? (
          <ComposerDialog
            key={target.campaignCreatorId}
            target={target}
            templates={templates}
            senderName={senderName}
            onClose={() => setTarget(null)}
          />
        ) : null}
      </Dialog>
    </OpenComposer.Provider>
  );
}

export function MessageButton({
  target,
  label = "Message",
  icon,
  size = "xs",
  variant = "outline",
  className,
}: {
  target: MessageTarget;
  /** The verb on the button, when "Message" is not the clearest word ("Reply", "Send link"). */
  label?: string;
  /** An icon before the label. */
  icon?: React.ReactNode;
  size?: "xs" | "sm" | "default";
  variant?: "outline" | "action" | "link" | "ghost" | "soft";
  className?: string;
}) {
  const open = useContext(OpenComposer);

  if (target.blockedReason) {
    return (
      <span className="text-xs text-muted-foreground" title={target.blockedReason}>
        Do not contact
      </span>
    );
  }
  if (destinationsFor(target).length === 0) {
    return <span className="text-xs text-muted-foreground">No way to reach</span>;
  }
  return (
    <Button type="button" size={size} variant={variant} disabled={!open} onClick={() => open?.(target)} className={className}>
      {icon}
      {label}
    </Button>
  );
}

type Outcome = {
  url: string;
  channel: Destination["channel"];
  copied: boolean;
  opened: boolean;
  logged: { ok: true; movedToContacted: boolean } | { ok: false; error: string };
};

/** The template that fits where this creator is in the journey, when the caller did not say. */
function purposeForStatus(status: CreatorStatus): TemplatePurpose {
  if (PRE_CONTACT_STATUSES.has(status)) return "first";
  if (status === "interested" || status === "agreed") return "selection";
  if (status === "content_expected") return "reminder";
  return "followup";
}

/** Where the message is going, in words: "Instagram DM", "your mail app", "Amazon Creator Connections", "TikTok profile". */
function placeName(destination: Destination | null): string {
  if (!destination) return "";
  if (destination.channel === "amazon") return "Amazon Creator Connections";
  if (destination.channel === "email") return "your mail app";
  if (destination.platform === "instagram") return "Instagram DM";
  return `${destination.platformWord} profile`;
}

function ComposerDialog({
  target,
  templates,
  senderName,
  onClose,
}: {
  target: MessageTarget;
  templates: MessageTemplate[];
  senderName: string;
  onClose: () => void;
}) {
  // The template that fits where this creator is in the journey.
  const preferred: TemplatePurpose = target.purpose ?? purposeForStatus(target.status);
  // null while the server re-checks the suppression list for this creator.
  const [allowed, setAllowed] = useState<MessageAllowed | null>(null);
  // Product: first the type (remembered from last time), then the exact piece of that type, by its real name.
  // "Other" still lets someone type the words by hand.
  const [lastType] = useState(readLastProduct);
  const [typeProducts, setTypeProducts] = useState<{ type: string; items: MessageProduct[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    // The remembered type's products come with the check, so the dialog does not wait on a second request.
    checkMessageAllowed(target.campaignCreatorId, lastType === OTHER_PRODUCT ? undefined : lastType).then(
      (result) => {
        if (cancelled) return;
        setAllowed(result);
        if (result.ok && result.initialProducts) setTypeProducts(result.initialProducts);
      },
      () => !cancelled && setAllowed({ ok: false, error: "Could not check the suppression list. Try again." }),
    );
    return () => {
      cancelled = true;
    };
  }, [target.campaignCreatorId, lastType]);

  // The ways to reach them: what the caller knew, widened by what the server knows (email, Creator Connections).
  const destinations = destinationsFor({
    profiles: target.profiles,
    email: target.email ?? (allowed?.ok ? allowed.email : null),
    amazonCreator: target.amazonCreator || (allowed?.ok ? allowed.amazonCreator : false),
    amazonHandle: target.amazonHandle || (allowed?.ok ? allowed.amazonHandle : null),
    creatorConnections: target.creatorConnections || (allowed?.ok ? allowed.creatorConnections : false),
  });
  // An Amazon Creator Connections campaign starts on Amazon, whatever the status (7 Dec 2026).
  const creatorConnections = Boolean(target.creatorConnections || (allowed?.ok && allowed.creatorConnections));
  const [destinationKey, setDestinationKey] = useState<string | null>(null);
  const destination = destinations.find((item) => item.key === destinationKey) ?? defaultDestination(destinations, target.status, creatorConnections);
  // The brand's Creator Connections page. Without it the Amazon option only copies: an admin adds the page in Settings.
  const connectionsUrl = allowed?.ok ? allowed.creatorConnectionsUrl : null;
  const amazonWithoutPage = destination?.channel === "amazon" && Boolean(allowed?.ok) && !connectionsUrl;

  // The general templates until the check returns this creator's campaign messages; then the campaign's own versions
  // replace the general ones they stand in for, and another campaign's never appear (mergeTemplates).
  const choices = useMemo(
    () => (allowed?.ok ? mergeTemplates(templates, allowed.campaignTemplates, allowed.campaign.id) : mergeTemplates(templates, [], null)),
    [allowed, templates],
  );
  // What the person picked by hand; until then (and after a channel change) the best fit is picked, so the campaign
  // version takes over once it has loaded.
  const [pickedId, setPickedId] = useState<string | null>(null);
  const templateId = pickedId && choices.some((t) => t.id === pickedId) ? pickedId : (pickTemplate(choices, preferred, destination?.channel ?? "dm")?.id ?? "");
  const campaignChoices = choices.filter((t) => t.campaignId);
  const generalChoices = choices.filter((t) => !t.campaignId);
  const [chosenType, setChosenType] = useState<string | null>(null);
  const productTypes = allowed?.ok ? allowed.productTypes : [];
  const productType = chosenType ?? (lastType === OTHER_PRODUCT || productTypes.includes(lastType) ? lastType : "");
  const [productId, setProductId] = useState("");
  const [otherText, setOtherText] = useState("");
  useEffect(() => {
    if (!productType || productType === OTHER_PRODUCT || typeProducts?.type === productType) return;
    let cancelled = false;
    productsForMessage(target.campaignCreatorId, productType).then(
      (items) => !cancelled && setTypeProducts({ type: productType, items }),
      () => !cancelled && setTypeProducts({ type: productType, items: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [productType, target.campaignCreatorId, typeProducts?.type]);
  const productItems = typeProducts?.type === productType ? typeProducts.items : null;
  // The product dropdowns only when the template names a product ({product}) and the creator has not chosen one yet:
  // the selection link and a first message need none, and reminders name the product the creator chose (30 Nov 2026).
  const giftProduct = allowed?.ok ? allowed.giftProduct : null;
  const needsProduct = Boolean(choices.find((t) => t.id === templateId)?.body.includes("{product}"));
  const askProduct = needsProduct && !giftProduct;
  const product = giftProduct
    ? giftProduct
    : productType === OTHER_PRODUCT ? otherText : (productItems?.find((item) => item.id === productId)?.phrase ?? "");
  // Manual edits to the message; cleared when a choice above changes.
  const [edited, setEdited] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [pending, startTransition] = useTransition();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const template = choices.find((t) => t.id === templateId);

  const body =
    edited ??
    (template && destination
      ? fillTemplate(template.body, {
          name: firstName(target.influencerName),
          handle: destination.handle ?? "",
          platform: destination.platformWord,
          sender: senderName,
          product,
          brand: allowed?.ok ? allowed.brand : "",
          selection_link: allowed?.ok ? allowed.selectionUrl : "",
          upload_link: allowed?.ok ? (allowed.uploadUrl ?? "") : "",
          amazon_link: allowed?.ok ? (allowed.amazonUrl ?? "") : "",
          campaign_products: allowed?.ok ? allowed.campaignProducts : "",
          store_link: allowed?.ok ? allowed.storeUrl : "",
        })
      : "");
  const unfilled = remainingPlaceholders(body);
  const where = placeName(destination);
  // Who to look for in Amazon: their storefront handle when known, else their first name.
  const amazonName = destination?.channel === "amazon" && destination.handle ? `@${destination.handle}` : firstName(target.influencerName);
  const verb = destination?.channel === "email" ? "Open mail app" : amazonWithoutPage ? "Copy message" : `Copy and open ${where}`;

  function chooseDestination(key: string) {
    setDestinationKey(key);
    // The new channel's best fit is picked again (an email gets the "Email: ..." version, Amazon its own).
    setPickedId(null);
    setEdited(null);
  }

  function copyAndOpen() {
    if (!destination) return;
    const text = body;
    let url: string;
    if (destination.channel === "dm" && destination.platform && destination.handle) {
      url = messageUrl(destination.platform, destination.handle);
    } else if (destination.channel === "amazon") {
      // No page saved for the brand: nothing is opened (7 Dec 2026), the message is only copied.
      url = connectionsUrl ?? "";
    } else {
      url = mailtoFor(destination.email ?? "", allowed?.ok ? `A gift from ${allowed.brand}` : "A gift for you", text);
    }

    // Copy and open must both happen synchronously inside the click, or browsers
    // block them. execCommand is synchronous; the async Clipboard API is the fallback.
    let copied = false;
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.select();
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      textarea.setSelectionRange(0, 0);
    }
    const clipboardWrite = copied
      ? null
      : navigator.clipboard?.writeText(text).then(
          () => true,
          () => false,
        );

    let opened = false;
    if (!url) {
      // Amazon without the brand's Creator Connections page: copy only.
    } else if (destination.channel === "email") {
      // A mail link hands the message to the mail app and leaves the portal where it is.
      window.location.assign(url);
      opened = true;
    } else {
      const tab = window.open(url, "_blank");
      if (tab) tab.opener = null;
      opened = tab !== null;
    }

    saveLastProduct(productType);

    startTransition(async () => {
      const [copiedLate, logged] = await Promise.all([
        clipboardWrite ?? copied,
        logOutboundMessage({
          campaignCreatorId: target.campaignCreatorId,
          channel: destination.channel,
          socialProfileId: destination.socialProfileId,
          templateId: template?.id ?? null,
          body: text,
        }),
      ]);
      setOutcome({ url, channel: destination.channel, copied: copiedLate, opened, logged });
    });
  }

  if (outcome) {
    return (
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Message for {target.influencerName}</DialogTitle>
          <DialogDescription>Nothing is sent automatically. Paste the message and send it yourself.</DialogDescription>
        </DialogHeader>
        <ul className="grid gap-2 text-sm">
          <li>{outcome.copied ? "Message copied to the clipboard." : "The message could not be copied. Copy it by hand from the box below."}</li>
          {outcome.channel === "email" ? (
            <li>
              Your mail app should have opened with the message ready.{" "}
              <a href={outcome.url} className="link underline">
                Open it again
              </a>
            </li>
          ) : outcome.channel === "amazon" && !outcome.url ? (
            <li>
              Amazon was not opened: this brand has no Creator Connections page saved yet. An admin pastes the page address in
              Settings. For now, open Creator Connections yourself, find {amazonName} and paste the message into the thread.
            </li>
          ) : outcome.channel === "amazon" ? (
            <li>
              {outcome.opened ? "Amazon opened in a new tab. " : "Your browser blocked the new tab. "}
              In Creator Connections, open the campaign, find {amazonName} and paste the message into the thread.{" "}
              <a href={outcome.url} target="_blank" rel="noopener noreferrer" className="link underline">
                Open Amazon
              </a>
            </li>
          ) : (
            <li>
              {outcome.opened ? `${where} opened in a new tab. ` : "Your browser blocked the new tab. "}
              <a href={outcome.url} target="_blank" rel="noopener noreferrer" className="link underline">
                Open {where}
              </a>
            </li>
          )}
          <li className={outcome.logged.ok ? undefined : "text-destructive"} role={outcome.logged.ok ? undefined : "alert"}>
            {outcome.logged.ok
              ? outcome.logged.movedToContacted
                ? "Logged. Status moved to Contacted."
                : "Logged. Status unchanged."
              : `Not logged: ${outcome.logged.error}`}
          </li>
        </ul>
        {outcome.copied ? null : <Textarea readOnly value={body} rows={8} className="text-sm" />}
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    );
  }

  return (
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Message {target.influencerName}</DialogTitle>
        <DialogDescription>
          {destination?.channel === "email"
            ? "Opens your mail app with the message ready. "
            : amazonWithoutPage
              ? "Copies the message. "
              : `Copies the message and opens ${where || "the profile"}. `}
          Nothing is sent automatically.
        </DialogDescription>
      </DialogHeader>

      <div className="grid items-start gap-3 sm:grid-cols-3">
        <div className="grid gap-1.5">
          <Label htmlFor="msg-destination">Send via</Label>
          <NativeSelect id="msg-destination" value={destination?.key ?? ""} onChange={(event) => chooseDestination(event.target.value)}>
            {destinations.length === 0 ? <option value="">No way to reach</option> : null}
            {destinations.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="msg-template">Template</Label>
          <NativeSelect
            id="msg-template"
            value={templateId}
            // Locked until the check returns, so a pick or an edit never lands on the general text the campaign's replaces.
            disabled={!allowed}
            onChange={(event) => {
              setPickedId(event.target.value);
              setEdited(null);
            }}
          >
            {choices.length === 0 ? <option value="">No templates</option> : null}
            {campaignChoices.length > 0 && allowed?.ok ? (
              <>
                <optgroup label={`${allowed.campaign.name} messages`}>
                  {campaignChoices.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {allowed.campaign.name}
                    </option>
                  ))}
                </optgroup>
                {generalChoices.length > 0 ? (
                  <optgroup label="General messages">
                    {generalChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </>
            ) : (
              generalChoices.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))
            )}
          </NativeSelect>
        </div>
        {askProduct ? (
        <div className="grid gap-1.5">
          <Label htmlFor="msg-product-type">Product type</Label>
          <NativeSelect
            id="msg-product-type"
            value={productType}
            disabled={!allowed}
            onChange={(event) => {
              setChosenType(event.target.value);
              // A new type starts with no piece chosen, so the last one never slips into the message.
              setProductId("");
              setOtherText("");
              setEdited(null);
            }}
          >
            <option value="">{allowed ? "Choose a type" : "Loading products…"}</option>
            {productTypes.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
            <option value={OTHER_PRODUCT}>Other (type it)</option>
          </NativeSelect>
        </div>
        ) : null}
      </div>

      {!askProduct ? null : productType === OTHER_PRODUCT ? (
        <div className="grid gap-1.5">
          <Label htmlFor="msg-product-other">Product, in your own words</Label>
          <Input
            id="msg-product-other"
            value={otherText}
            placeholder="e.g. our Christmas table set"
            autoFocus={chosenType === OTHER_PRODUCT}
            onChange={(event) => {
              setOtherText(event.target.value);
              setEdited(null);
            }}
          />
        </div>
      ) : productType ? (
        <div className="grid gap-1.5">
          <Label htmlFor="msg-product">Product</Label>
          <NativeSelect
            id="msg-product"
            value={productId}
            disabled={!productItems || productItems.length === 0}
            onChange={(event) => {
              setProductId(event.target.value);
              setEdited(null);
            }}
          >
            <option value="">
              {!productItems ? "Loading…" : productItems.length === 0 ? "No products of this type" : `Choose one of ${productItems.length} ${productType.toLowerCase()} products`}
            </option>
            {(productItems ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </NativeSelect>
        </div>
      ) : null}

      {needsProduct && giftProduct ? (
        <p className="text-sm text-muted-foreground">
          Product: <span className="font-semibold text-foreground">{giftProduct.replace(/^our /, "")}</span>, the one the creator chose.
        </p>
      ) : null}

      <div className="grid gap-1.5">
        <Label htmlFor="msg-body">Message</Label>
        <Textarea
          id="msg-body"
          ref={textareaRef}
          value={body}
          rows={11}
          className="text-sm"
          readOnly={!allowed}
          onChange={(event) => setEdited(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          {unfilled.length > 0 ? (
            <span className="text-destructive">
              Still to fill in: {unfilled.map((name) => `{${name}}`).join(", ")}.
              {unfilled.map((name) => (UNFILLED_HINTS[name] ? ` ${UNFILLED_HINTS[name]}` : "")).join("")}
            </span>
          ) : edited !== null ? (
            "Edited by hand. Changing the channel, template or product resets your edits."
          ) : amazonWithoutPage ? (
            <span className="text-warning-text">
              This brand has no Creator Connections page saved, so Amazon will not open. An admin pastes the page address in Settings.
            </span>
          ) : destination?.channel === "amazon" ? (
            `Amazon opens in a new tab. Open the campaign there, find ${amazonName} and paste the message into the thread.`
          ) : (
            "You can edit the text before copying."
          )}
        </p>
      </div>

      {allowed && !allowed.ok ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          Do not contact. {allowed.error}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="action"
          disabled={pending || !allowed?.ok || !destination || !body.trim() || unfilled.length > 0}
          onClick={copyAndOpen}
        >
          {pending ? "Logging..." : allowed === null ? "Checking..." : verb}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
