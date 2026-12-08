// Setu's scheduler on the Droplet (container "setu-ticks"). Lives at /opt/setu/setu-ticks.mjs; docker-compose.yml runs it.
// It only rings the bell: it calls the app's own /api/cron addresses with the shared CRON_SECRET, exactly as Netlify's
// scheduled functions do (netlify/functions/*.mts and netlify/lib/call-app.mts). The rules live in the app.
//
// The same times as Netlify, in UTC (IST is UTC + 5:30):
//   30 2 * * *        /api/cron/automations     every day 08:00 IST (follow-ups, silent creators, content clocks, uploads)
//   */10 3-14 * * *   /api/cron/jobs            every 10 minutes, 08:30 to 20:20 IST (discovery and scoring slices, Amazon,
//                                               gifts, ERP products, Dropbox, post finder)
//   0 3 * * 1         /api/cron/weekly-summary  Monday 08:30 IST (the weekly summary email)
//
// SCHEDULER in /opt/setu/.env:  on = ring at those times.  Anything else (or missing) = off: nothing is called.
// ONLY ONE scheduler may be on: Netlify's or this one, never both (README.md, "Switch day").
// The secret is sent in a request header from inside this process; it is never on a command line or in a log.

const SCHEDULE = [
  { name: "daily-automations", path: "/api/cron/automations", due: (t) => t.hour === 2 && t.minute === 30, timeoutMs: 330_000 },
  { name: "job-tick", path: "/api/cron/jobs", due: (t) => t.hour >= 3 && t.hour <= 14 && t.minute % 10 === 0, timeoutMs: 120_000 },
  { name: "weekly-summary", path: "/api/cron/weekly-summary", due: (t) => t.weekday === 1 && t.hour === 3 && t.minute === 0, timeoutMs: 120_000 },
];

const on = (process.env.SCHEDULER ?? "").trim().toLowerCase() === "on";
const base = (process.env.SETU_URL ?? "http://setu:3000/setu").replace(/\/+$/, "");
const secret = (process.env.CRON_SECRET ?? "").trim();
const running = new Set();

const log = (message) => console.log(`${new Date().toISOString()} ${message}`);

async function ring(job) {
  if (running.has(job.name)) {
    log(`${job.name}: the last call has not finished yet; skipped this time`);
    return;
  }
  running.add(job.name);
  try {
    const response = await fetch(`${base}${job.path}`, {
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(job.timeoutMs),
    });
    const text = (await response.text()).replace(/\s+/g, " ").slice(0, 500);
    log(`${job.name}: ${response.status} ${text}`);
  } catch (error) {
    log(`${job.name}: failed (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    running.delete(job.name);
  }
}

// The minute the scheduler starts in is skipped: after a redeploy inside a due minute (say Monday 03:00:40 UTC) the old
// container may already have rung that job, and ringing it again would send the weekly email twice.
let lastMinute = new Date().toISOString().slice(0, 16);
function tick() {
  const now = new Date();
  const key = now.toISOString().slice(0, 16); // one run per minute, even if the timer fires twice
  if (key !== lastMinute) {
    lastMinute = key;
    const t = { hour: now.getUTCHours(), minute: now.getUTCMinutes(), weekday: now.getUTCDay() };
    for (const job of SCHEDULE) if (job.due(t)) void ring(job);
  }
  // Wake up again just after the start of the next minute.
  setTimeout(tick, 60_000 - (Date.now() % 60_000) + 1_000);
}

if (!on) {
  log("SCHEDULER is off: nothing will be called. Set SCHEDULER=on in /opt/setu/.env only on switch day (README.md).");
  // Stay up quietly, so Docker does not keep restarting the container.
  setInterval(() => {}, 24 * 60 * 60 * 1000);
} else if (!secret) {
  log("SCHEDULER is on but CRON_SECRET is empty in /opt/setu/.env: nothing will be called.");
  setInterval(() => {}, 24 * 60 * 60 * 1000);
} else {
  log(`SCHEDULER is on: calling ${base}/api/cron/... at the Netlify times (UTC).`);
  tick();
}
