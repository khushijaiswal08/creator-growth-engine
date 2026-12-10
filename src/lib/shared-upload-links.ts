/**
 * A brand's own Dropbox upload links (10 Dec 2026, Yahika): one for photos, one for videos, the same for every
 * creator of that brand. When a brand has them, the creator's Setu content link shows these two buttons in place of
 * Setu's own per-creator Dropbox folder, so the files land in the folders the team already uses.
 *
 * These are Dropbox "file request" links: anyone holding one can upload, nobody can see what is in the folder. They are
 * sent to creators anyway, so they are not secrets. Setu cannot see which creator sent which file through them, so a
 * creator using them does NOT move to "Content received" by itself (that rule stays: only files Setu really sees count).
 * The team marks it on the Content page. Dropbox asks the uploader's name; the page asks for the Instagram name there.
 */
export type SharedUploadLinks = { photos: string; videos: string };

const LINKS: Record<string, SharedUploadLinks> = {
  ridhi: {
    photos: "https://www.dropbox.com/request/RsOpbn1PbznAwtq5WkIW",
    videos: "https://www.dropbox.com/request/O3ICSAeo1AuPUetm8uo6",
  },
};

const FILE_REQUEST = /^https:\/\/www\.dropbox\.com\/request\/[A-Za-z0-9]+$/;

/** The brand's photo and video links, or null when the brand uses Setu's own upload. */
export function sharedUploadLinks(brandId: string): SharedUploadLinks | null {
  const links = LINKS[brandId];
  if (!links || !FILE_REQUEST.test(links.photos) || !FILE_REQUEST.test(links.videos)) return null;
  return links;
}
