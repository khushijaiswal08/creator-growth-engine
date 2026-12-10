/**
 * The company Dropbox, where creators' raw content (photos and videos) and story recordings land (23 Nov 2026).
 *
 * Creator Setu never carries the videos itself: for each creator it creates a Dropbox
 * file request pointing at that creator's own folder, the creator uploads there on
 * Dropbox's page (large files, no Dropbox account needed), and the daily jobs list the
 * folder to see what arrived. The app is a scoped Dropbox app, ideally with "App folder"
 * access, so it can only ever see its own folder.
 *
 * Settings (Netlify secrets, never in the repo):
 *   DROPBOX_APP_KEY, DROPBOX_APP_SECRET, DROPBOX_REFRESH_TOKEN  the app and its one sign-in
 *   DROPBOX_ROOT       folder inside the app's space for uploads (default "/Creator Setu")
 *   DROPBOX_WEB_ROOT   where that space sits in the Dropbox website (default "/Apps/Creator Setu"
 *                      for an App folder app; "" for a Full Dropbox app), for the team's links
 *   DROPBOX_API_URL, DROPBOX_CONTENT_URL, DROPBOX_AUTH_URL  only for the local stand-in
 */

const API = () => process.env.DROPBOX_API_URL?.trim() || "https://api.dropboxapi.com/2";
const AUTH = () => process.env.DROPBOX_AUTH_URL?.trim() || "https://api.dropbox.com/oauth2/token";
const TIMEOUT_MS = 15_000;

export function dropboxConfigured(): boolean {
  return Boolean(process.env.DROPBOX_APP_KEY?.trim() && process.env.DROPBOX_APP_SECRET?.trim() && process.env.DROPBOX_REFRESH_TOKEN?.trim());
}

/** The folder inside the app's space that holds every creator's folder. */
export function dropboxRoot(): string {
  const root = (process.env.DROPBOX_ROOT ?? "/Creator Setu").trim() || "/Creator Setu";
  return `/${root.replace(/^\/+|\/+$/g, "")}`;
}

export class DropboxError extends Error {}
/** The caller's time ran out before Dropbox answered: not Dropbox's fault, tried again next time. */
export class DropboxOutOfTime extends Error {}

/**
 * How long one request may wait: the usual 15 seconds, or less when the caller has a deadline (a
 * background run must end inside the hosting's ~10-second limit). No time left at all: stop now.
 */
function waitFor(deadline?: number): AbortSignal {
  if (deadline === undefined) return AbortSignal.timeout(TIMEOUT_MS);
  const left = deadline - Date.now();
  if (left < 300) throw new DropboxOutOfTime("No time left for Dropbox in this run.");
  return AbortSignal.timeout(Math.min(TIMEOUT_MS, left));
}

/** A fetch that turns running out of the caller's time into DropboxOutOfTime. */
async function timedFetch(url: string, init: RequestInit, deadline?: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: waitFor(deadline) });
  } catch (error) {
    if (deadline !== undefined && Date.now() >= deadline - 50) throw new DropboxOutOfTime("Dropbox did not answer in the time this run had left.");
    throw error;
  }
}

let cached: { token: string; until: number } | null = null;

/** A short-lived access token from the refresh token (Dropbox's offline access). Kept until a minute before it expires. */
async function accessToken(deadline?: number): Promise<string> {
  const now = Date.now();
  if (cached && cached.until > now) return cached.token;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: process.env.DROPBOX_REFRESH_TOKEN?.trim() ?? "",
    client_id: process.env.DROPBOX_APP_KEY?.trim() ?? "",
    client_secret: process.env.DROPBOX_APP_SECRET?.trim() ?? "",
  });
  const response = await timedFetch(AUTH(), { method: "POST", body }, deadline);
  const json = (await response.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!response.ok || !json?.access_token) throw new DropboxError("Dropbox refused the sign-in. The app's keys or its sign-in need renewing.");
  cached = { token: json.access_token, until: now + Math.max(60, (json.expires_in ?? 14_400) - 60) * 1000 };
  return cached.token;
}

/** One Dropbox API call. The error text never carries a token. */
async function call<T>(path: string, args: unknown, deadline?: number): Promise<{ ok: true; value: T } | { ok: false; status: number; summary: string }> {
  const token = await accessToken(deadline);
  const response = await timedFetch(
    `${API()}${path}`,
    { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(args) },
    deadline,
  );
  const json = (await response.json().catch(() => null)) as (T & { error_summary?: string }) | null;
  if (!response.ok) return { ok: false, status: response.status, summary: String(json?.error_summary ?? response.statusText).slice(0, 200) };
  return { ok: true, value: json as T };
}

/** A folder name Dropbox accepts and people can read: no slashes or reserved characters, not too long. */
export function folderName(text: string): string {
  const clean = text.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return (clean || "creator").slice(0, 80);
}

/** Creates the folder; a folder that already exists is fine. */
export async function ensureFolder(path: string, deadline?: number): Promise<void> {
  const made = await call("/files/create_folder_v2", { path, autorename: false }, deadline);
  if (!made.ok && !/conflict/.test(made.summary)) throw new DropboxError(`Dropbox could not create the folder (${made.summary}).`);
}

/** A file request that drops everything uploaded into `destination`. Anyone with the link can upload; nobody can see the folder. */
export async function createFileRequest(title: string, destination: string, deadline?: number): Promise<{ id: string; url: string }> {
  const made = await call<{ id: string; url: string }>("/file_requests/create", { title: title.slice(0, 140), destination, open: true }, deadline);
  if (!made.ok) throw new DropboxError(`Dropbox could not create the upload link (${made.summary}).`);
  return { id: made.value.id, url: made.value.url };
}

/** Closes a file request: its link stops taking uploads. One already gone counts as closed. */
export async function closeFileRequest(id: string, deadline?: number): Promise<void> {
  const closed = await call("/file_requests/update", { id, open: false }, deadline);
  if (!closed.ok && !/not_found/.test(closed.summary)) throw new DropboxError(`Dropbox could not close the upload link (${closed.summary}).`);
}

export type DropboxFile = { id: string; name: string; path: string; size: number; uploadedAt: Date };

/** The files directly in a folder (not in subfolders). A folder that does not exist yet has none. */
export async function listFiles(folder: string, max = 500, deadline?: number): Promise<DropboxFile[]> {
  type Entry = { ".tag": string; id: string; name: string; path_display?: string; size?: number; server_modified?: string };
  type Page = { entries: Entry[]; cursor: string; has_more: boolean };
  const files: DropboxFile[] = [];
  let page = await call<Page>("/files/list_folder", { path: folder, recursive: false, limit: 200 }, deadline);
  for (let guard = 0; guard < 20; guard++) {
    if (!page.ok) {
      if (/not_found/.test(page.summary)) return files;
      throw new DropboxError(`Dropbox could not list the folder (${page.summary}).`);
    }
    for (const entry of page.value.entries) {
      if (entry[".tag"] !== "file") continue;
      files.push({ id: entry.id, name: entry.name, path: entry.path_display ?? `${folder}/${entry.name}`, size: entry.size ?? 0, uploadedAt: entry.server_modified ? new Date(entry.server_modified) : new Date() });
      if (files.length >= max) return files;
    }
    if (!page.value.has_more) return files;
    page = await call<Page>("/files/list_folder/continue", { cursor: page.value.cursor }, deadline);
  }
  return files;
}

/**
 * Moves a file inside the app's space (10 Dec 2026: photos and videos sorted into their own folders). The folder is
 * made when missing; a name already taken there gets Dropbox's own " (1)" ending. Returns the file's new path; its
 * id stays the same.
 */
export async function moveFile(from: string, to: string, deadline?: number): Promise<string> {
  const moved = await call<{ metadata: { path_display?: string } }>("/files/move_v2", { from_path: from, to_path: to, autorename: true, allow_ownership_transfer: false }, deadline);
  if (!moved.ok) throw new DropboxError(`Dropbox could not move the file (${moved.summary}).`);
  return moved.value.metadata.path_display ?? to;
}

/** The subfolder of a creator's folder a file is sorted into, by its kind. Other files stay where they landed. */
export const SORTED_FOLDERS = { photo: "Photos", video: "Videos" } as const;

/** The storage key a Dropbox file gets on its ContentAsset row: unique per file, and how the team's links find it. */
// Dropbox ids look like "id:a4ayc_80_OEAAAAAAAAAXw"; the "id:" prefix is dropped so the key splits cleanly.
export const dropboxKey = (file: { id: string; path: string }) => `dropbox:${file.id.replace(/^id:/, "")}:${file.path}`;
export const isDropboxKey = (key: string) => key.startsWith("dropbox:");
/** The Dropbox file id inside a storage key: stays the same when the file is renamed or moved. */
export const dropboxIdOf = (key: string) => /^dropbox:([A-Za-z0-9_-]*):/.exec(key)?.[1] ?? key;

/** Where the team opens a folder or a file in the Dropbox website (they are signed in to the company Dropbox). */
export function dropboxWebUrl(path: string, preview?: string): string {
  const webRoot = (process.env.DROPBOX_WEB_ROOT ?? "/Apps/Creator Setu").trim().replace(/\/+$/, "");
  const full = `${webRoot}${path}`.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `https://www.dropbox.com/home${full}${preview ? `?preview=${encodeURIComponent(preview)}` : ""}`;
}

/** The folder and file name behind a Dropbox storage key, for a link to it. */
export function dropboxKeyParts(key: string): { folder: string; name: string } | null {
  const match = /^dropbox:[A-Za-z0-9_-]*:(.*)$/.exec(key);
  if (!match) return null;
  const path = match[1];
  const cut = path.lastIndexOf("/");
  return { folder: path.slice(0, cut) || "/", name: path.slice(cut + 1) };
}
