"use client";

import type { CreatorStatus, TemplatePurpose } from "@prisma/client";
import { createContext, useContext, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { checkMessageAllowed, logOutboundMessage, type MessageAllowed } from "@/actions/messages";
import { deleteSavedMessage, saveMessage } from "@/actions/saved-messages";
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
import { SAVED_BODY_MAX, SAVED_NAME_MAX, SAVED_PREFIX, savedFor, toPlaceholders, type SavedMessageView } from "@/lib/saved-messages";
import { PRE_CONTACT_STATUSES } from "@/lib/status";
import { fillTemplate, firstName, PURPOSE_LABELS, remainingPlaceholders, withoutProduct } from "@/lib/template";

/** campaignId is set on a campaign's own message (it comes with the server check); pages pass general templates only. */
type MessageTemplate = { id: string; name: string; purpose: TemplatePurpose; body: string; campaignId?: string | null; replacesId?: string | null };

const OpenComposer = createContext<((target: MessageTarget) => void) | null>(null);

/** For buttons that are not the standard MessageButton: opens the composer of the nearest MessageComposer. */
export function useOpenComposer(): ((target: MessageTarget) => void) | null {
  return useContext(OpenComposer);
}

// Where the fix is when these stay empty: the team would not guess it from the placeholder alone.
const UNFILLED_HINTS: Record<string, string> = {
  campaign_products: "Add in-stock products on this campaign's Messages tab.",
  store_link: "Add the brand's Amazon store page in Settings.",
};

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
  useEffect(() => {
    let cancelled = false;
    checkMessageAllowed(target.campaignCreatorId).then(
      (result) => !cancelled && setAllowed(result),
      () => !cancelled && setAllowed({ ok: false, error: "Could not check the suppression list. Try again." }),
    );
    return () => {
      cancelled = true;
    };
  }, [target.campaignCreatorId]);

  // The ways to reach them: what the caller knew, widened by what the server knows (email, Creator Connections).
  const allDestinations = destinationsFor({
    profiles: target.profiles,
    email: target.email ?? (allowed?.ok ? allowed.email : null),
    amazonCreator: target.amazonCreator || (allowed?.ok ? allowed.amazonCreator : false),
    amazonHandle: target.amazonHandle || (allowed?.ok ? allowed.amazonHandle : null),
    creatorConnections: target.creatorConnections || (allowed?.ok ? allowed.creatorConnections : false),
  });
  // A brand with no Amazon tools (Ridhi, 10 Dec 2026) never offers the Amazon Creator Connections channel.
  const amazonTools = !allowed?.ok || allowed.amazonTools;
  const destinations = amazonTools ? allDestinations : allDestinations.filter((item) => item.channel !== "amazon");
  // An Amazon Creator Connections campaign starts on Amazon, whatever the status (7 Dec 2026).
  const creatorConnections = amazonTools && Boolean(target.creatorConnections || (allowed?.ok && allowed.creatorConnections));
  const [destinationKey, setDestinationKey] = useState<string | null>(null);
  const destination = destinations.find((item) => item.key === destinationKey) ?? defaultDestination(destinations, target.status, creatorConnections);
  // The brand's Creator Connections page. Without it the Amazon option only copies: an admin adds the page in Settings.
  const connectionsUrl = allowed?.ok ? allowed.creatorConnectionsUrl : null;
  const amazonWithoutPage = destination?.channel === "amazon" && Boolean(allowed?.ok) && !connectionsUrl;
  // Their Instagram, for "Open Instagram": the chosen channel when it is Instagram, else their first Instagram (9 Dec 2026).
  const instagram =
    destination?.channel === "dm" && destination.platform === "instagram" && destination.handle
      ? destination
      : (destinations.find((item) => item.channel === "dm" && item.platform === "instagram" && item.handle) ?? null);

  // The general templates until the check returns this creator's campaign messages; then the campaign's own versions
  // replace the general ones they stand in for, and another campaign's never appear (mergeTemplates).
  const choices = useMemo(
    () => (allowed?.ok ? mergeTemplates(templates, allowed.campaignTemplates, allowed.campaign.id) : mergeTemplates(templates, [], null)),
    [allowed, templates],
  );
  // The person's own saved messages (10 Dec 2026): from the check, then as they save, update or delete one here.
  const [savedHere, setSavedHere] = useState<SavedMessageView[] | null>(null);
  const saved = savedHere ?? (allowed?.ok ? allowed.savedMessages : []);
  const savedChoices: MessageTemplate[] = saved.map((message) => ({ id: `${SAVED_PREFIX}${message.id}`, name: message.name, purpose: message.purpose, body: message.body, campaignId: null }));
  const channel = destination?.channel ?? "dm";
  // What the person picked by hand; until then (and after a channel change) the best fit is picked: their own saved
  // message for this kind of message on this channel first, then the campaign's version once it has loaded.
  const [pickedId, setPickedId] = useState<string | null>(null);
  // Theirs for this kind of message, or theirs written from the very template that would open anyway.
  const standardPick = pickTemplate(choices, preferred, channel);
  const ownFit = savedFor(saved, preferred, channel) ?? saved.find((message) => message.channel === channel && message.basedOnId !== null && message.basedOnId === standardPick?.id);
  const templateId =
    pickedId && (choices.some((t) => t.id === pickedId) || savedChoices.some((t) => t.id === pickedId))
      ? pickedId
      : ownFit
        ? `${SAVED_PREFIX}${ownFit.id}`
        : (standardPick?.id ?? "");
  const campaignChoices = choices.filter((t) => t.campaignId);
  const generalChoices = choices.filter((t) => !t.campaignId);
  // No Product dropdown (9 Dec 2026): {product} names the piece the creator chose, or general words before that.
  const giftProduct = allowed?.ok ? allowed.giftProduct : null;
  const product = giftProduct ?? "";
  // Manual edits to the message; cleared when a choice above changes.
  const [edited, setEdited] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [pending, startTransition] = useTransition();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The "Save as my message" box, while it is open.
  const [draft, setDraft] = useState<{ id: string | null; name: string; purpose: TemplatePurpose; body: string } | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [savingDraft, startSaving] = useTransition();

  const template = savedChoices.find((t) => t.id === templateId) ?? choices.find((t) => t.id === templateId);
  const savedMessage = templateId.startsWith(SAVED_PREFIX) ? saved.find((message) => `${SAVED_PREFIX}${message.id}` === templateId) : undefined;
  const needsProduct = Boolean(template?.body.includes("{product}"));

  // What the placeholders fill in with for this creator; also used the other way round when a message is saved.
  const fill = {
    name: firstName(target.influencerName),
    handle: destination?.handle ?? "",
    platform: destination?.platformWord ?? "",
    sender: senderName,
    product,
    brand: allowed?.ok ? allowed.brand : "",
    selection_link: allowed?.ok ? allowed.selectionUrl : "",
    upload_link: allowed?.ok ? (allowed.uploadUrl ?? "") : "",
    amazon_link: allowed?.ok ? (allowed.amazonUrl ?? "") : "",
    campaign_products: allowed?.ok ? allowed.campaignProducts : "",
    store_link: allowed?.ok ? allowed.storeUrl : "",
  };

  const body = edited ?? (template && destination ? fillTemplate(giftProduct ? template.body : withoutProduct(template.body), fill) : "");

  /** Opens the save box with the message as it is now, the creator's own details turned back into placeholders. */
  function startSave(update: boolean) {
    setDraftError(null);
    setConfirmDelete(false);
    const purpose = savedMessage?.purpose ?? template?.purpose ?? preferred;
    setDraft({
      id: update && savedMessage ? savedMessage.id : null,
      name: update && savedMessage ? savedMessage.name : `My ${template && !savedMessage ? template.name : PURPOSE_LABELS[purpose].toLowerCase()}`.slice(0, SAVED_NAME_MAX),
      purpose,
      body: toPlaceholders(body, fill),
    });
  }

  function submitDraft() {
    if (!draft) return;
    startSaving(async () => {
      const result = await saveMessage({ ...draft, channel, basedOnId: savedMessage ? savedMessage.basedOnId : (template?.id ?? null) });
      if (!result.ok) {
        setDraftError(result.error);
        return;
      }
      setSavedHere(result.saved);
      setPickedId(result.savedId ? `${SAVED_PREFIX}${result.savedId}` : null);
      setEdited(null);
      setDraft(null);
    });
  }

  function removeSaved() {
    if (!savedMessage) return;
    startSaving(async () => {
      const result = await deleteSavedMessage(savedMessage.id);
      if (!result.ok) {
        setDraftError(result.error);
        return;
      }
      setSavedHere(result.saved);
      setPickedId(null);
      setEdited(null);
      setConfirmDelete(false);
    });
  }
  const unfilled = remainingPlaceholders(body);
  // With the selection link in the message: how many pieces this creator may choose (10 Dec 2026). Saved when logged.
  const sharesSelectionLink = Boolean(allowed?.ok && allowed.selectionUrl && body.includes(allowed.selectionUrl));
  const [pickedLimit, setPickedLimit] = useState<number | null>(null);
  const selectionLimit = pickedLimit ?? (allowed?.ok ? allowed.selectionLimit : 1);
  const where = placeName(destination);
  // Who to look for in Amazon: their storefront handle when known, else their first name.
  const amazonName = destination?.channel === "amazon" && destination.handle ? `@${destination.handle}` : firstName(target.influencerName);
  const verb =
    destination?.channel === "email"
      ? "Open mail app"
      : amazonWithoutPage
        ? "Copy message"
        : destination?.platform === "instagram" && destination.channel === "dm"
          ? "Copy & open Instagram"
          : `Copy and open ${where}`;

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

    startTransition(async () => {
      const [copiedLate, logged] = await Promise.all([
        clipboardWrite ?? copied,
        logOutboundMessage({
          campaignCreatorId: target.campaignCreatorId,
          channel: destination.channel,
          socialProfileId: destination.socialProfileId,
          // A saved message is logged as the template it was written from, so the reports count it the same way.
          templateId: savedMessage ? savedMessage.basedOnId : (template?.id ?? null),
          body: text,
          selectionLimit: sharesSelectionLink ? selectionLimit : null,
        }),
      ]);
      setOutcome({ url, channel: destination.channel, copied: copiedLate, opened, logged });
    });
  }

  /** Only opens their Instagram DM, to read it: nothing is copied or logged, and no template is needed. */
  function openInstagram() {
    if (!instagram?.platform || !instagram.handle) return;
    const tab = window.open(messageUrl(instagram.platform, instagram.handle), "_blank");
    if (tab) tab.opener = null;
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

      <div className="grid items-start gap-3 sm:grid-cols-2">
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
            {choices.length === 0 && savedChoices.length === 0 ? <option value="">No templates</option> : null}
            {savedChoices.length > 0 ? (
              <optgroup label="My saved messages">
                {savedChoices.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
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
            ) : savedChoices.length > 0 ? (
              <optgroup label="Standard messages">
                {generalChoices.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            ) : (
              generalChoices.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))
            )}
          </NativeSelect>
        </div>
      </div>

      {sharesSelectionLink ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Label htmlFor="msg-limit">Pieces they can choose on the link</Label>
          <NativeSelect id="msg-limit" value={String(selectionLimit)} onChange={(event) => setPickedLimit(Number(event.target.value))} className="w-auto">
            {[1, 2, 3, 4, 5].map((value) => (
              <option key={value} value={value}>
                {value === 1 ? "1 piece" : `Up to ${value} pieces`}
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

      {draft ? (
        <div className="grid gap-3 rounded-xl border bg-surface-2/50 p-4">
          <div>
            <p className="font-bold">{draft.id ? "Update your saved message" : "Save as my message"}</p>
            <p className="text-xs text-muted-foreground">
              Only you see your saved messages. Next time you write this kind of message, yours is picked for you. The standard one stays in the list.
            </p>
          </div>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="saved-name">Name</Label>
              <Input id="saved-name" value={draft.name} maxLength={SAVED_NAME_MAX} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="saved-purpose">Use it for</Label>
              <NativeSelect id="saved-purpose" value={draft.purpose} onChange={(event) => setDraft({ ...draft, purpose: event.target.value as TemplatePurpose })}>
                {(Object.keys(PURPOSE_LABELS) as TemplatePurpose[]).map((purpose) => (
                  <option key={purpose} value={purpose}>
                    {PURPOSE_LABELS[purpose]}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="saved-body">Message</Label>
            <Textarea id="saved-body" value={draft.body} rows={9} maxLength={SAVED_BODY_MAX} className="text-sm" onChange={(event) => setDraft({ ...draft, body: event.target.value })} />
            <p className="text-xs text-muted-foreground">
              Words in curly brackets fill in for each creator: {"{name}"} is their first name, {"{selection_link}"} their own gift link. This creator&apos;s name and links were
              turned into these already; check before saving.
            </p>
          </div>
          {draftError ? (
            <p role="alert" className="text-sm text-destructive">
              {draftError}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(null)} disabled={savingDraft}>
              Cancel
            </Button>
            <Button type="button" variant="action" size="sm" onClick={submitDraft} disabled={savingDraft || !draft.name.trim() || !draft.body.trim()}>
              {savingDraft ? "Saving..." : draft.id ? "Update" : "Save"}
            </Button>
          </div>
        </div>
      ) : null}

      <div className={draft ? "hidden" : "grid gap-1.5"}>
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
            "Edited by hand. Changing the channel or template resets your edits."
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
        {allowed?.ok && body.trim() ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] font-bold">
            {confirmDelete && savedMessage ? (
              <span className="flex flex-wrap items-center gap-2 font-semibold">
                Delete &ldquo;{savedMessage.name}&rdquo;? Messages already sent are kept.
                <Button type="button" size="xs" variant="outline" onClick={removeSaved} disabled={savingDraft}>
                  {savingDraft ? "Deleting..." : "Delete"}
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmDelete(false)} disabled={savingDraft}>
                  Keep it
                </Button>
              </span>
            ) : (
              <>
                <button type="button" className="text-primary hover:underline" onClick={() => startSave(false)}>
                  Save as my message
                </button>
                {savedMessage ? (
                  <>
                    <button type="button" className="text-primary hover:underline" onClick={() => startSave(true)}>
                      Update &ldquo;{savedMessage.name}&rdquo;
                    </button>
                    <button type="button" className="text-destructive hover:underline" onClick={() => setConfirmDelete(true)}>
                      Delete it
                    </button>
                  </>
                ) : null}
              </>
            )}
            {draftError && !draft ? <span className="font-semibold text-destructive">{draftError}</span> : null}
          </div>
        ) : null}
      </div>

      {allowed && !allowed.ok ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          Do not contact. {allowed.error}
        </p>
      ) : null}

      <DialogFooter className={draft ? "hidden" : undefined}>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        {instagram ? (
          <Button type="button" variant="action" disabled={Boolean(allowed && !allowed.ok)} onClick={openInstagram}>
            Open Instagram
          </Button>
        ) : null}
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
