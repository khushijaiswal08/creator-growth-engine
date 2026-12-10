/**
 * The Name box on the Add creator form after a pasted link was read (9 Dec 2026): filled only when it is empty or
 * still holds the name filled in last time, so whatever the person typed is never overwritten. When the new link
 * gives no name (another platform, a personal account, a failed read), Setu's own earlier fill is cleared, so the
 * previous link's name is never saved under the new creator.
 */
export function nameAfterPreview(current: string, lastFilled: string | null, previewName: string | null): string {
  if (!previewName) return lastFilled !== null && current === lastFilled ? "" : current;
  if (current.trim() === "" || current === lastFilled) return previewName;
  return current;
}

/** The Followers box, by the same rule: Instagram's figure goes in as a plain number that is sent with the add. */
export function followersAfterPreview(current: string, lastFilled: string | null, previewFollowers: number | null): string {
  return nameAfterPreview(current, lastFilled, previewFollowers === null ? null : String(previewFollowers));
}
