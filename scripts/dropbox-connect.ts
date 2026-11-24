/**
 * One-time Dropbox sign-in for Creator Setu (24 Nov 2026). Run on your own computer:
 *
 *   pnpm exec tsx scripts/dropbox-connect.ts
 *
 * It asks for the Dropbox app's key and secret (from the app's Settings page in the Dropbox App
 * Console), opens Dropbox's "Allow" page, then asks for the code Dropbox shows. It writes the
 * three values Netlify needs into data/dropbox-netlify-values.txt (data/ is never committed).
 * Nothing is sent anywhere except to Dropbox. Run it in your own terminal, never in a shared screen.
 */
import { exec } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";

const OUT = "data/dropbox-netlify-values.txt";

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const appKey = (await rl.question("1. Paste the App key, then press Enter: ")).trim();
  const appSecret = (await rl.question("2. Paste the App secret, then press Enter: ")).trim();
  if (!/^[a-z0-9]{8,40}$/i.test(appKey) || !/^[a-z0-9]{8,40}$/i.test(appSecret)) {
    rl.close();
    throw new Error("That does not look like an App key and App secret. Copy them again from the app's Settings page.");
  }
  const allow = `https://www.dropbox.com/oauth2/authorize?client_id=${encodeURIComponent(appKey)}&response_type=code&token_access_type=offline`;
  console.log("\n3. Dropbox's Allow page opens in your browser. Sign in as the company Dropbox owner, click Allow, and copy the code it shows.");
  console.log(`   If nothing opens, copy this address into the browser:\n   ${allow}\n`);
  exec(`start "" "${allow}"`);
  const code = (await rl.question("4. Paste the code from Dropbox, then press Enter: ")).trim();
  rl.close();

  const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, grant_type: "authorization_code", client_id: appKey, client_secret: appSecret }),
  });
  const body = (await response.json().catch(() => ({}))) as { refresh_token?: string; error_description?: string; error?: string };
  if (!response.ok || !body.refresh_token) {
    throw new Error(`Dropbox did not accept the code (${body.error_description ?? body.error ?? response.status}). Codes work once and only for a few minutes: run this again.`);
  }
  await mkdir("data", { recursive: true });
  await writeFile(
    OUT,
    [
      "Add these three in Netlify: Site configuration > Environment variables > Add a variable.",
      "Then delete this file.",
      "",
      `DROPBOX_APP_KEY=${appKey}`,
      `DROPBOX_APP_SECRET=${appSecret}`,
      `DROPBOX_REFRESH_TOKEN=${body.refresh_token}`,
      "",
    ].join("\n"),
    "utf8",
  );
  console.log(`\nDone. The three values are in ${OUT}. Copy them into Netlify, then delete the file.`);
}

main().catch((error) => {
  console.error(`\n${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
