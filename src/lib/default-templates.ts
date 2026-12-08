import type { TemplatePurpose } from "@prisma/client";

/**
 * The general message templates a new portal starts with. Since 5 Dec 2026 they open straight with the message
 * (no "Hi {name}": the portal's name for a creator is often a handle or wrong) and carry no teammate's name
 * ({sender}): messages speak as the brand. The team can still edit them under Admin > Templates.
 */
export const DEFAULT_TEMPLATES: { name: string; purpose: TemplatePurpose; body: string }[] = [
  {
    name: "First touch",
    purpose: "first",
    body: `We're {brand}, and we make hand block-printed home textiles. Your {platform} (@{handle}) caught our eye, and we think {product} would sit well in your home.

We'd love to send you one as a gift, with no obligation to post. Would you be open to that?`,
  },
  {
    name: "Follow-up",
    purpose: "followup",
    body: `Just following up on our earlier note about gifting you {product}. No pressure at all. If it's of interest, reply here and we'll take care of the rest.`,
  },
  {
    name: "Agreed - next steps",
    purpose: "agreed",
    body: `Lovely to have you on board. To send {product}, could you share your full name, shipping address and a phone number for the courier?

If you do post about it, please disclose that it was gifted (for example #gifted) so we both stay within FTC rules.`,
  },
  {
    name: "Product selection link",
    purpose: "selection",
    body: `So glad you'd like to work with {brand}! Please choose the piece you'd love and tell us where to send it here:

{selection_link}

It takes about a minute, and the link is just for you.`,
  },
  {
    name: "Delivery note",
    purpose: "delivered",
    body: `Tracking tells us your {brand} parcel has arrived. We hope it looks lovely in your space. No rush at all: whenever you have a moment, we would love to see it.`,
  },
  {
    name: "Arrival check",
    purpose: "arrival",
    body: `Just checking that everything arrived as expected and that {product} is the right size and colour for you. If anything is not quite right, tell us and we will sort it out.`,
  },
  {
    name: "Content reminder",
    purpose: "reminder",
    body: `We hope your {brand} piece arrived safely and you're enjoying it. We'd love to see it in your space whenever you have a moment to share. If you post, please tag us and mention that it was gifted.

When your photos and videos are ready, you can send us the originals here:
{upload_link}

Let us know if you need anything from us.`,
  },
  {
    name: "Posting date check",
    purpose: "deadline",
    body: `We agreed on a post around now, so we wanted to check in. Is there a date that works for you? If you have already posted, send us the link and we will make sure we share it.`,
  },
  {
    name: "Send your files",
    purpose: "upload",
    body: `Thank you so much for creating with our {product}. Could you send us the original video and photos, in full quality rather than the version from Instagram? This private link takes about a minute, and you can tell us there how we may use them:
{upload_link}

Thank you!`,
  },
  {
    name: "Welcome back",
    purpose: "welcome_back",
    body: `We loved the content you made with {brand} last time, and we have new pieces we think you would enjoy. Would you like to choose another one as a gift? As before, there is no obligation to post.`,
  },
  {
    name: "Amazon: first message",
    purpose: "first",
    body: `Thank you for joining our {brand} campaign on Creator Connections. We would love to send you {product} as a gift, so you can show it in your content with no strings attached.

Could you share the best email or Instagram handle to reach you on? We will send a private link where you choose your piece and tell us where to ship it.`,
  },
  // 7 Dec 2026: the Creator Connections versions of the selection link and of asking about a collaboration. Names
  // with "Amazon" are used only on the Amazon channel (pickTemplate), and Creator Connections threads stay short.
  {
    name: "Amazon: product selection link",
    purpose: "selection",
    body: `Thank you for working with {brand} on Creator Connections! Please choose the piece you'd love and tell us where to send it here:

{selection_link}

It takes about a minute, and the link is just for you.`,
  },
  {
    name: "Amazon: collab and affiliate",
    purpose: "other",
    body: `We're {brand}, and we love your Amazon storefront. Would you like to collaborate with us and promote our pieces through your storefront?

If it's easier, share an email or your Instagram handle and we will follow up there.`,
  },
  {
    name: "Thank you",
    purpose: "other",
    body: `Thank you for sharing {product} on your {platform}. We really enjoyed seeing it in your space.`,
  },
];

// Wording that changes once the message speaks as the brand instead of one teammate.
const AS_THE_BRAND: [RegExp, string][] = [
  [/I'm \{sender\} from \{brand\}\. We make/g, "We're {brand}, and we make"],
  [/It's \{sender\} from \{brand\}\. We loved the content you made with us/g, "We loved the content you made with {brand}"],
  [/\bmy earlier note\b/g, "our earlier note"],
  [/\bI'll take care\b/g, "we'll take care"],
  [/\bI hope your\b/g, "We hope your"],
  [/\bso I wanted\b/g, "so we wanted"],
  [/\btell me and we\b/g, "tell us and we"],
  [/\bsend me the link and I will\b/g, "send us the link and we will"],
  [/\bLet me know\b/g, "Let us know"],
];

/**
 * A stored template body without the greeting and the teammate's name: the opening "Hi {name}," line (or the
 * "Hi {name}! " in front of a sentence) goes, sign-off lines that are only {sender} go, and "I"/"me" wording that
 * belonged to the teammate becomes "we"/"us". Used by scripts/plain-template-wording.ts on stored templates.
 */
export function plainWording(body: string): string {
  let text = body.replace(/\r\n/g, "\n");
  text = text.replace(/^\s*(?:Hi|Hello|Hey|Dear)\s+\{name\}\s*[,!.]?[ \t]*/i, "");
  for (const [pattern, replacement] of AS_THE_BRAND) text = text.replace(pattern, replacement);
  text = text
    .split("\n")
    .filter((line) => !/^\s*\{sender\}\s*(?:,\s*\{brand\})?\s*$/.test(line))
    .join("\n");
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What still needs a person after plainWording: a teammate's name or a greeting it could not take out safely. */
export function wordingLeftovers(body: string): string[] {
  const left: string[] = [];
  if (body.includes("{sender}")) left.push("still names the teammate ({sender})");
  if (/^\s*(?:Hi|Hello|Hey|Dear)\b/i.test(body)) left.push("still starts with a greeting");
  if (/\b(Yahika|Aditi|Preeti)\b/i.test(body)) left.push("names a teammate");
  return left;
}
