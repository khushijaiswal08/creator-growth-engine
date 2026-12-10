import { db } from "@/lib/db";

/**
 * Whether the connections that run in the background still work (24 Nov 2026). Until now a Meta key
 * that expired, a Dropbox sign-in that was revoked or an ERP that refused Setu's key only showed in
 * the hosting's logs, so the team found out when creators complained. Each background step now
 * notes in ApiCall whether it worked; the latest note per connection says whether it is broken, and
 * admins see the problem on Home and on the Admin page, with what to do.
 */

export type HealthService = "dropbox" | "dropbox_pages" | "post_finder" | "erp_products";

export const HEALTH_SERVICES: Record<HealthService, { name: string; impact: string; fix: string }> = {
  dropbox: {
    name: "Dropbox (creators' clips)",
    impact: "New clips creators upload are not being noticed, so nobody moves to Content received.",
    fix: "Check that the Creator Setu app is still connected in the company Dropbox. If it was disconnected, sign in again and put the new DROPBOX_REFRESH_TOKEN in Netlify.",
  },
  dropbox_pages: {
    name: "Dropbox upload pages",
    impact: "A creator pressed \"Upload raw content\" and could not get their upload page. They were asked to reply with a link instead.",
    fix: "Check in the company Dropbox that the Creator Setu app still has its permissions (file_requests.write and files.content.write). If it keeps happening, tell Claude what the error says.",
  },
  post_finder: {
    name: "Instagram post finder (Meta key)",
    impact: "Setu has stopped finding creators' posts and updating their likes and comments.",
    fix: "The Meta key (META_ACCESS_TOKEN) has probably expired. Make a new long-lived token and replace it in Netlify.",
  },
  erp_products: {
    name: "Product list from the ERP",
    impact: "New Amazon listings, stock and live or not live are not coming in. The list in Setu stays as it was.",
    fix: "Open Admin, Products, to see the error. If the key was refused, check ERP_PRODUCTS_KEY in Netlify with Umesh.",
  },
};

/**
 * What to do, from what actually went wrong: the general advice above fits a refused key, but Meta's
 * "(#10) no permission" and an ERP that is too slow need different steps (seen on live, 5 Dec 2026).
 */
export function fixFor(service: HealthService, error: string | null): string {
  const said = error ?? "";
  if (service === "post_finder" && /\(#10\)|permission/i.test(said)) {
    return "Meta has not given the app permission to read other accounts' posts (Business Discovery). The key is fine. This needs Meta's approval for the app (App Review, submitted 17 Nov). Until then, log creators' posts by hand on their page.";
  }
  if (service === "erp_products" && /did not answer in time/i.test(said)) {
    return "The ERP takes longer than Setu can wait to send the product list. The key is fine. Ask Umesh to make the list answer faster (a ready-made list, and a quick \"no change\" reply). Sync now on Admin, Products waits a little longer and may still work.";
  }
  return HEALTH_SERVICES[service].fix;
}

/** A good result is noted at most this often; failures more often, so the time shown stays current. */
const OK_EVERY_MS = 6 * 60 * 60 * 1000;
const FAILED_EVERY_MS = 60 * 60 * 1000;
/** A failure older than this, with nothing since, is no longer shown (the step has not run since). */
const SHOW_FOR_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Notes whether a background connection worked. Never throws: a note that cannot be written must not
 * stop the work it is about.
 */
export async function recordHealth(service: HealthService, ok: boolean, error: string | null = null, at?: Date): Promise<void> {
  // Stamped with the real time (a background run's start can be seconds earlier); `at` is for tests.
  const now = at ?? new Date();
  try {
    const last = await db.apiCall.findFirst({ where: { service }, orderBy: { createdAt: "desc" }, select: { ok: true, createdAt: true } });
    const age = last ? now.getTime() - last.createdAt.getTime() : Infinity;
    // A change (broken to working or back) is always noted; the same state again only now and then.
    if (last && last.ok === ok && age < (ok ? OK_EVERY_MS : FAILED_EVERY_MS)) return;
    await db.apiCall.create({ data: { service, label: "health", ok, error: error?.slice(0, 500) ?? null, ...(at ? { createdAt: at } : {}) } });
  } catch {
    // Nothing: see above.
  }
}

export type ConnectionProblem = { service: HealthService; name: string; since: Date; error: string | null; impact: string; fix: string };

/** The background connections whose latest note says they failed, newest first. */
export async function connectionProblems(now = new Date()): Promise<ConnectionProblem[]> {
  const services = Object.keys(HEALTH_SERVICES) as HealthService[];
  const latest = await Promise.all(
    services.map((service) =>
      db.apiCall.findFirst({ where: { service }, orderBy: { createdAt: "desc" }, select: { ok: true, error: true, createdAt: true } }).then((row) => ({ service, row })),
    ),
  );
  return latest
    .filter(({ row }) => row && !row.ok && now.getTime() - row.createdAt.getTime() < SHOW_FOR_MS)
    .map(({ service, row }) => ({ service, ...HEALTH_SERVICES[service], fix: fixFor(service, row!.error), since: row!.createdAt, error: row!.error }))
    .sort((a, b) => b.since.getTime() - a.since.getTime());
}
