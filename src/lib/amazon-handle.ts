/**
 * A creator's Amazon storefront handle (7 Dec 2026): the part after amazon.com/shop/. Aditi works Cotton Print Club's
 * Amazon Creator Connections, where many creators have no Instagram, TikTok or YouTube profile we know of, so a
 * creator can be added by this handle alone. Stored lowercase, without @.
 */

const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{1,79}$/;

/**
 * "@name", "name", "amazon.com/shop/name", "https://www.amazon.com/shop/name?ref=..", "amazon.com/shop/influencer-abc123"
 * all give "name" (or "influencer-abc123"). Anything else (spaces, another site, an Amazon page that is not a
 * storefront) gives null.
 */
export function normalizeAmazonHandle(raw: string | null | undefined): string | null {
  let value = (raw ?? "").trim();
  if (!value) return null;
  // A storefront address, with or without https:// and www., on any Amazon site (amazon.com, amazon.co.uk ...).
  const looksLikeAddress = /^(https?:\/\/)?([a-z0-9-]+\.)*amazon\.[a-z.]+\//i.test(value) || /^https?:\/\//i.test(value);
  if (looksLikeAddress) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
      return null;
    }
    if (!/(^|\.)amazon\.[a-z.]+$/i.test(url.hostname)) return null;
    const match = /^\/shop\/([^/?#]+)\/?/i.exec(url.pathname);
    if (!match) return null;
    try {
      value = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }
  value = value.replace(/^@/, "").toLowerCase();
  return HANDLE_RE.test(value) ? value : null;
}

/** The creator's storefront on Amazon. */
export function amazonStorefrontUrl(handle: string): string {
  return `https://www.amazon.com/shop/${encodeURIComponent(handle)}`;
}

/** What the team reads when a handle does not look right. */
export const AMAZON_HANDLE_HELP = "That Amazon handle does not look right. Type the part after amazon.com/shop/, or paste the storefront link.";
