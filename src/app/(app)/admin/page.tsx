import type { Metadata } from "next";
import { ArchiveSampleButton, SendSummaryButton } from "@/components/admin-forms";
import { InstagramConnectionPanel } from "@/components/instagram-connection-panel";
import { MarketplaceFieldsButton } from "@/components/marketplace-fields";
import { PageHeader, Panel } from "@/components/panel";
import { db } from "@/lib/db";
import { erpProductsConfigured } from "@/lib/erp-products";
import { connectionProblems } from "@/lib/connection-health";
import { dropboxConfigured } from "@/lib/dropbox";
import { formatUsd } from "@/lib/model-prices";
import { emailConfigured } from "@/lib/email";
import { formatDateTime } from "@/lib/format";
import { hashtagBudget, HASHTAG_LIMIT } from "@/lib/hashtag-quota";
import { marketplaceStatus } from "@/lib/marketplace-status";
import { RUN_STATUS_LABELS } from "@/lib/discovery-labels";
import { mcfConfigured } from "@/lib/mcf";
import { missingMetaLoginSettings, readLoginConnection } from "@/lib/meta-connection";
import { BRANDS } from "@/lib/brands";
import { storageMode } from "@/lib/content-storage";
import { scoringConfigured, scoringModel } from "@/lib/scoring";
import { requireAdmin } from "@/lib/session";

export const metadata: Metadata = { title: "Admin" };

export default async function AdminPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdmin();
  const metaResult = (await searchParams).meta;
  const missingLogin = missingMetaLoginSettings();
  const loginConnected = (await readLoginConnection()) !== null;

  const [sampleCreators, sampleCampaigns, budget, lastScoring, marketplace, problems] = await Promise.all([
    db.influencer.count({ where: { isSample: true, archived: false } }),
    db.campaign.count({ where: { isSample: true, status: { not: "archived" } } }),
    hashtagBudget(),
    db.scoringRun.findFirst({ orderBy: { startedAt: "desc" } }),
    marketplaceStatus(),
    connectionProblems(),
  ]);
  const sampleRemaining = sampleCreators + sampleCampaigns;

  const services = [
    { name: "YouTube discovery", ready: Boolean(process.env.YOUTUBE_API_KEY?.trim()), setting: "YOUTUBE_API_KEY" },
    {
      name: "Instagram hashtag search (Meta)",
      ready: Boolean(process.env.META_ACCESS_TOKEN?.trim() && process.env.IG_BUSINESS_ID?.trim()),
      // The same two settings as the Creator Marketplace: name only the ones that are empty.
      setting: marketplace.missing.join(" and "),
    },
    // Ready with the server settings, or for this browser after "Connect Instagram with Facebook" (one hour).
    { name: "Instagram Creator Marketplace", ready: marketplace.configured || loginConnected, setting: marketplace.missing.map((name) => (name === "META_ACCESS_TOKEN" ? "META_ACCESS_TOKEN (a Page access token)" : name)).join(" and ") },
    { name: "Connect Instagram with Facebook (Facebook Login for Business)", ready: missingLogin.length === 0, setting: missingLogin.length > 1 ? `${missingLogin.slice(0, -1).join(", ")} and ${missingLogin.at(-1)}` : missingLogin.join("") },
    { name: `AI fit scoring (${scoringModel()})`, ready: scoringConfigured(), setting: "ANTHROPIC_API_KEY" },
    { name: "Product list from the ERP (hourly)", ready: erpProductsConfigured(), setting: "ERP_PRODUCTS_URL and ERP_PRODUCTS_KEY" },
    { name: "Dropbox for creators' clips", ready: dropboxConfigured(), setting: "DROPBOX_APP_KEY, DROPBOX_APP_SECRET and DROPBOX_REFRESH_TOKEN" },
    { name: "Content library storage (Cloudflare R2)", ready: storageMode() === "s3", setting: "CONTENT_S3_ENDPOINT, CONTENT_S3_BUCKET, CONTENT_S3_ACCESS_KEY_ID and CONTENT_S3_SECRET_ACCESS_KEY" },
    ...BRANDS.map((brand) => ({ name: `One-click Amazon orders, ${brand.name}`, ready: mcfConfigured(brand.id), setting: `SPAPI_LWA_CLIENT_ID_${brand.sellerAccount.toUpperCase().replace(/-/g, "_")}, SPAPI_LWA_CLIENT_SECRET_${brand.sellerAccount.toUpperCase().replace(/-/g, "_")} and SPAPI_REFRESH_TOKEN_${brand.sellerAccount.toUpperCase().replace(/-/g, "_")}` })),
  ];
  const emailReady = emailConfigured();

  return (
    <>
      <PageHeader title="Admin" />

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div id="connections" className="scroll-mt-20">
        <Panel title="Connections working in the background">
          {problems.length === 0 ? (
            <p className="px-4 py-3 text-muted-foreground">No problems noted. Dropbox, the Instagram post finder and the ERP product list report here if they stop working.</p>
          ) : (
            <ul className="divide-y">
              {problems.map((problem) => (
                <li key={problem.service} className="grid gap-1 px-4 py-3 text-sm">
                  <p className="font-bold text-danger-text">
                    {problem.name} stopped working, last tried {problem.since.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                  </p>
                  {problem.error ? <p className="text-muted-foreground">What happened: {problem.error}</p> : null}
                  <p>{problem.impact}</p>
                  <p>
                    <span className="font-semibold">What to do:</span> {problem.fix}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        </div>

        <Panel title="Connected services">
          <dl className="divide-y">
            {services.map((service) => (
              <div key={service.name} className="flex items-baseline justify-between gap-3 px-4 py-2.5">
                <dt className="font-medium">{service.name}</dt>
                <dd className={service.ready ? "" : "text-muted-foreground"}>
                  {service.ready ? "Configured" : `Not configured: ${service.setting} ${service.setting.includes(" and ") ? "are" : "is"} missing`}
                </dd>
              </div>
            ))}
          </dl>
          <p className="border-t px-4 py-2.5 text-muted-foreground">
            Keys are set in the server environment (.env locally, Site configuration › Environment variables on Netlify) and are never shown here.
          </p>
        </Panel>

        <InstagramConnectionPanel result={typeof metaResult === "string" ? metaResult : null} />

        <Panel title="Instagram Creator Marketplace">
          <div className="grid gap-2 p-4">
            <dl className="grid gap-1 text-sm">
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Status:</dt>
                <dd>{marketplace.configured ? "Configured (token and business account set; whether Meta accepts the token shows on the first run)" : `Not configured: ${marketplace.missing.join(" and ")} ${marketplace.missing.length > 1 ? "are" : "is"} missing`}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Last run:</dt>
                <dd>{marketplace.lastRun ? `${formatDateTime(marketplace.lastRun.at)}, ${RUN_STATUS_LABELS[marketplace.lastRun.status as keyof typeof RUN_STATUS_LABELS] ?? marketplace.lastRun.status}, for "${marketplace.lastRun.campaign}"` : "never"}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Last error:</dt>
                <dd className="min-w-0 break-words">{marketplace.lastError ? `${formatDateTime(marketplace.lastError.at)}: ${marketplace.lastError.message}` : "none"}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Requests in the last hour:</dt>
                <dd>{marketplace.requestsLastHour}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Fields requested:</dt>
                <dd>{marketplace.fields.length > 0 ? marketplace.fields.join(", ") : "none yet (Meta returns creator ids only)"}</dd>
              </div>
            </dl>
            <MarketplaceFieldsButton configured={marketplace.configured} />
          </div>
        </Panel>

        <Panel title="Instagram hashtag allowance">
          <div className="grid gap-1 p-4">
            <p>
              <span className="stat-number text-2xl">{budget.used}</span> of{" "}
              {HASHTAG_LIMIT} different hashtags used in the last 7 days. {budget.remaining} left.
            </p>
            <p className="text-muted-foreground">
              {budget.activeTags.length > 0
                ? `In use: ${budget.activeTags.map((tag) => `#${tag}`).join(", ")}`
                : "No hashtags searched in the last 7 days."}
            </p>
          </div>
        </Panel>

        <Panel title="Last AI scoring run">
          <p className="p-4">
            {lastScoring
              ? `${formatDateTime(lastScoring.startedAt)}: ${lastScoring.scored} scored, ${lastScoring.failed} failed, ${lastScoring.requests} requests, ${lastScoring.inputTokens.toLocaleString("en-US")} input and ${lastScoring.outputTokens.toLocaleString("en-US")} output tokens, about ${formatUsd(lastScoring.estimatedCostUsd === null ? null : Number(lastScoring.estimatedCostUsd))} (${lastScoring.model}, prompt ${lastScoring.promptVersion}).`
              : "No scoring has been run yet."}
          </p>
        </Panel>

        <Panel title="Weekly summary email">
          <div className="grid gap-3 p-4">
            <p>
              {emailReady
                ? `Every Monday, last week's messages, replies, gifts shipped and content posted go to ${process.env.SUMMARY_EMAIL_TO?.trim()}.`
                : "Not configured: set SMTP_URL, SUMMARY_EMAIL_FROM and SUMMARY_EMAIL_TO in the server environment."}
            </p>
            <SendSummaryButton configured={emailReady} />
          </div>
        </Panel>

        <Panel title="Sample data">
          <div className="grid gap-3 p-4">
            <p>
              {sampleRemaining === 0
                ? "All sample creators and campaigns are archived."
                : `${sampleCreators} sample creators and ${sampleCampaigns} sample campaigns are still visible.`}
            </p>
            <ArchiveSampleButton remaining={sampleRemaining} />
          </div>
        </Panel>
      </div>
    </>
  );
}
