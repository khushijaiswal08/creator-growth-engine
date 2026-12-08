import { withBase } from "@/lib/base-path";
import { DisconnectInstagramButton } from "@/components/instagram-connection";
import { Panel } from "@/components/panel";
import { formatDateTime } from "@/lib/format";
import { brandInstagramAccount, marketplaceConnection, missingMetaLoginSettings, readLoginConnection, type InstagramAccount } from "@/lib/meta-connection";
import { MetaGraphError } from "@/lib/meta-graph";

/** What the address says after Facebook sends the admin back (a short code, never anything from Meta). */
const RESULTS: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Instagram connected with Facebook. Creator searches from this browser use it for the next hour." },
  "connected-first": { ok: true, text: "Instagram connected with Facebook. Several Pages have an Instagram account, so the first one is used (see the note below)." },
  denied: { ok: false, text: "Facebook Login was cancelled, so nothing was connected." },
  state: { ok: false, text: "The sign-in could not be checked (it took too long or came from another window). Please click Connect again." },
  missing: { ok: false, text: "Facebook Login is not set up yet: META_APP_ID, META_APP_SECRET and META_LOGIN_CONFIG_ID must be set in the server settings." },
  "no-instagram": { ok: false, text: "None of the Facebook Pages you allowed has an Instagram business account linked. Link the brand's Instagram account to its Facebook Page, then connect again." },
  "wrong-account": { ok: false, text: "The Instagram account in IG_BUSINESS_ID was not among the Pages you allowed. Connect again and tick the brand's Page." },
  permission: { ok: false, text: "Facebook did not give the permissions Creator Setu needs. Connect again and allow all of them." },
  failed: { ok: false, text: "Facebook Login did not finish. Please try again. If it keeps failing, check the Facebook app settings (app ID, app secret and login configuration)." },
};

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="text-muted-foreground">{label}:</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

/**
 * Admin › Connected services: connect the brand's Instagram with Facebook Login for Business, and show the
 * account it connected (read with instagram_basic). No token is ever rendered.
 */
export async function InstagramConnectionPanel({ result }: { result: string | null }) {
  const [login, connection] = await Promise.all([readLoginConnection(), marketplaceConnection()]);
  const missing = missingMetaLoginSettings();
  const shown = result ? RESULTS[result] : undefined;

  let account: InstagramAccount | null = null;
  let accountError: string | null = null;
  if (connection) {
    try {
      account = await brandInstagramAccount(connection);
    } catch (error) {
      accountError = error instanceof MetaGraphError ? error.message : "The account could not be read from Meta.";
    }
  }

  return (
    <Panel title="Connected Instagram account">
      <div id="instagram" className="grid scroll-mt-20 gap-3 p-4">
        {shown ? (
          <p role={shown.ok ? "status" : "alert"} className={shown.ok ? "rounded-md border px-3 py-2 text-sm" : "rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"}>
            {shown.text}
          </p>
        ) : null}

        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-3">
            {missing.length === 0 ? (
              // A plain link, not <Link>: the browser must leave for Facebook, and nothing may prefetch it.
              <a href={withBase("/api/meta/connect")} className="inline-flex h-[42px] items-center justify-center rounded-xl bg-[#1877F2] px-[18px] text-sm font-bold text-white transition-all hover:-translate-y-px hover:bg-[#166FE5]">
                {login ? "Connect again with Facebook" : "Connect Instagram with Facebook"}
              </a>
            ) : (
              <span className="inline-flex h-[42px] items-center rounded-xl bg-[#1877F2] px-[18px] text-sm font-bold text-white opacity-45">Connect Instagram with Facebook</span>
            )}
            {login ? <DisconnectInstagramButton /> : null}
          </div>
          <p className="text-sm text-muted-foreground">
            Opens Facebook so you can sign in and allow Creator Setu to search the Instagram Creator Marketplace for our brand. Nothing is posted.
          </p>
          {missing.length > 0 ? <p className="text-sm text-muted-foreground">Not set up yet: {missing.join(", ")} {missing.length > 1 ? "are" : "is"} missing in the server settings.</p> : null}
        </div>

        {connection ? (
          <div className="grid gap-3 rounded-md border px-3 py-3">
            {account ? (
              <div className="flex items-center gap-3">
                {account.profilePictureUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={account.profilePictureUrl} alt="" referrerPolicy="no-referrer" className="size-14 shrink-0 rounded-full border object-cover" />
                ) : (
                  <div className="size-14 shrink-0 rounded-full border bg-surface-2" aria-hidden />
                )}
                <div className="grid min-w-0 gap-0.5">
                  <p className="font-bold">{account.username ? `@${account.username}` : "(no username)"}</p>
                  {account.name ? <p className="text-sm text-muted-foreground">{account.name}</p> : null}
                </div>
              </div>
            ) : null}
            <dl className="grid gap-1 text-sm">
              <Line label="Instagram account ID">{account?.id ?? connection.igUserId}</Line>
              {account ? <Line label="Followers">{account.followers === null ? "not returned" : account.followers.toLocaleString("en-US")}</Line> : null}
              {account?.mediaCount !== null && account?.mediaCount !== undefined ? <Line label="Posts">{account.mediaCount.toLocaleString("en-US")}</Line> : null}
              <Line label="Connected by">
                {connection.source === "login" ? `Facebook Login in this browser${login?.pageName ? `, Page "${login.pageName}"` : ""}, until ${formatDateTime(new Date(login?.expiresAt ?? Date.now()))}` : "Server setting (META_ACCESS_TOKEN and IG_BUSINESS_ID)"}
              </Line>
              {login?.note ? <Line label="Note">{login.note}</Line> : null}
              {login && login.permissions.length > 0 ? (
                <Line label="Permissions granted">
                  {login.permissions.map((permission) => (permission.status === "granted" ? permission.name : `${permission.name} (${permission.status})`)).join(", ")}
                </Line>
              ) : null}
            </dl>
            {accountError ? (
              <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                {accountError}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">Read with instagram_basic: our brand&apos;s Instagram business account. Creator searches run from this account.</p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No Instagram account connected yet.</p>
        )}
      </div>
    </Panel>
  );
}
