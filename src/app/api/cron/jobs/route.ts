import { BRANDS } from "@/lib/brands";
import { checkDropboxUploads } from "@/lib/content-upload";
import { dropboxConfigured } from "@/lib/dropbox";
import { refuseUnlessScheduler } from "@/lib/cron-auth";
import { tickJobs } from "@/lib/jobs";
import { mcfConfigured } from "@/lib/mcf";
import { autoSendApprovedGifts } from "@/lib/mcf-auto";
import { syncAmazonOrders } from "@/lib/mcf-flow";
import { erpProductsDue, syncErpProducts } from "@/lib/erp-products";
import { findCreatorPosts } from "@/lib/post-finder";
import { refreshWebsiteCollections } from "@/lib/website-collections";

export const dynamic = "force-dynamic";

/**
 * Called every ten minutes in working hours by netlify/functions/job-tick.mts
 * with the shared secret. Continues any running discovery or scoring job by
 * one slice, and on the first tick of each hour reads back what Amazon did
 * with the gifts sent through one-click MCF (only when a brand has the keys).
 */
export async function GET(request: Request) {
  const refused = refuseUnlessScheduler(request);
  if (refused) return refused;
  const now = new Date();
  const started = Date.now();
  // The ERP's product list, about once an hour (most reads are a short "no change"). When due it has the run to itself,
  // with a fixed slice of time; the other steps carry on at the next tick, ten minutes later. Never on the first tick
  // of the hour, which belongs to the Amazon check below.
  if (now.getUTCMinutes() >= 10 && (await erpProductsDue(now).catch(() => false))) {
    const products = await syncErpProducts({ now, timeoutMs: 5_000 }).then(
      (result) => ({ outcome: result.outcome, message: result.message }),
      () => null,
    );
    return Response.json({ ok: true, products });
  }
  const jobs = await tickJobs(now);
  // The Amazon check gets what is left of the run, at most four seconds; whatever it does not reach is seen next hour.
  const budgetMs = Math.min(4_000, 8_000 - (Date.now() - started));
  const amazon = now.getUTCMinutes() < 10 && budgetMs > 1_000 && BRANDS.some((brand) => mcfConfigured(brand.id)) ? await syncAmazonOrders(now, { budgetMs }) : null;
  // Automatic orders (only brands an admin switched on, with keys) run on the other ticks of the hour, never in
  // the same run as the hourly check, so the two never add up past the function's time limit.
  const autoBudgetMs = Math.min(4_000, 8_000 - (Date.now() - started));
  const autoSend =
    !amazon && now.getUTCMinutes() >= 10 && autoBudgetMs > 1_500 && BRANDS.some((brand) => mcfConfigured(brand.id))
      ? await autoSendApprovedGifts(now, { budgetMs: autoBudgetMs })
      : null;
  // Creators' Dropbox folders (when Dropbox is connected): whatever time is left, at most three seconds.
  // A folder not reached is checked on the next tick; each folder is looked at once every ten minutes at most.
  const dropboxBudgetMs = Math.min(3_000, 8_000 - (Date.now() - started));
  const dropbox = dropboxConfigured() && dropboxBudgetMs > 800 ? await checkDropboxUploads(now, dropboxBudgetMs) : null;
  // The post finder: a few shipped creators' public posts per tick (each creator once a day), with what time is left.
  const postsBudgetMs = Math.min(2_500, 8_000 - (Date.now() - started));
  const posts = postsBudgetMs > 800 ? await findCreatorPosts(now, postsBudgetMs).catch(() => null) : null;
  // The Ridhi website's menu collections for the selection link: a few per run, each about once a day.
  const websiteBudgetMs = Math.min(2_500, 8_000 - (Date.now() - started));
  const website = websiteBudgetMs > 1_200 ? await refreshWebsiteCollections(now, websiteBudgetMs).catch(() => null) : null;
  return Response.json({ ok: true, ...jobs, amazon, autoSend, dropbox, posts, website });
}
