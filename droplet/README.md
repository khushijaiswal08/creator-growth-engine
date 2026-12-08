# Creator Setu on the shared Droplet (`/setu`): the files and the order of work

Written 7 Dec 2026. **Nothing here is installed yet.** It copies how Flowmerce runs on the same Droplet
(`flowmerce-main/droplet/` in the ridhi-apps repository).

Creator Setu runs as ONE app container, `setu`, next to R-one, the ERP pages, Flowmerce and RidhiHR360, and is reached at
`https://erp.ridhiblockprint.info/setu`. A second, very small container, `setu-ticks`, is its scheduler (it replaces Netlify's
three scheduled functions). The database stays where it is (Supabase): nothing about the data moves.

Until "Switch day" (below) the live site stays on Netlify (`https://creator-growth-engine.netlify.app`) and the team keeps using it.

## The files

| File | What it is | Where on the Droplet |
|---|---|---|
| `docker-compose.yml` | the app (capped at 640 MB, no published port, health check) and the scheduler (96 MB) | `/opt/setu/` |
| `setu-ticks.mjs` | the scheduler: calls Setu's daily, 10-minute and Monday jobs at Netlify's times, only when `SCHEDULER=on` | `/opt/setu/` |
| `deploy-setu.sh` | switches to a new image, waits for healthy, goes back by itself if it isn't (root-owned) | `/opt/setu/` |
| `setup-deploy-setu-user.sh` | makes the `deploy-setu` login whose key can run only the deploy script | `/opt/setu/` |
| `front-door-setu.location` | the nginx rule for `/setu` | `/opt/setu/` |
| `install-front-door.sh` | adds that rule to the live front-door file, tests nginx, puts the old file back if nginx says no | `/opt/setu/` |
| `.env.example` | the list of settings Setu needs (names only, no values) | becomes `/opt/setu/.env` |
| `../Dockerfile`, `../.dockerignore` | how the image is built (no secrets, no build cache inside) | GitHub builds it |
| `.github/workflows/setu-droplet.yml` | test, build the image, wait for approval, deploy | GitHub |
| `.github/workflows/setu-checks.yml` | lint, type check, tests and the `/setu` build on every pull request that touches `Creator-Setu/` | GitHub |

## Before anything: memory (the owner's yes)

The Droplet has 2 GB in total and the containers already there are capped at about 1.9 GB together (Flowmerce 1 GB, R-one
384 MB, the test backend 256 MB, sellora-ticks 256 MB, the ERP pages 32 MB, plus RidhiHR360). Setu adds up to 640 MB + 96 MB.
Run `free -m` on the Droplet first. If "available" is under about 900 MB, **resize the Droplet first** (2 GB to 4 GB, about
$6 a month more, the owner's yes first), as Flowmerce's README describes.

## Order of work (nothing is public until step 10, nothing runs on a timer until Switch day)

1. **Umesh, sudo:** `sudo install -d -o ridhi -g ridhi /opt/setu`.
2. **Copy the six server files** (`docker-compose.yml`, `setu-ticks.mjs`, `deploy-setu.sh`, `setup-deploy-setu-user.sh`,
   `front-door-setu.location`, `install-front-door.sh`) into `/opt/setu/`. They must keep Unix line endings
   (`droplet/.gitattributes` makes git do that; if copied by hand from Windows, run `sed -i 's/\r$//' /opt/setu/*`).
3. **On the office PC:** a new key, `ssh-keygen -t ed25519 -C setu-ci -f $HOME\.ssh\setu_deploy` (empty passphrase; do not
   overwrite `rone_deploy`, `erp_deploy` or `flowmerce_deploy`). Copy `setu_deploy.pub` to `/opt/setu/deploy-key.pub`.
4. **Umesh, sudo:** `sudo bash /opt/setu/setup-deploy-setu-user.sh`. It ends with "DONE: deploy-setu can only run ...".
   If it prints an ssh allow-list (`allowusers ...`), add `deploy-setu` to it, as was done for `deploy-flowmerce`.
5. **The owner, on the server:** `/opt/setu/.env`, file mode 600 (`chmod 600 /opt/setu/.env`), typed or pasted by the owner
   (never in chat, the repository or GitHub). Start from `.env.example` and the values on Netlify, with these differences:
   - `APP_URL=https://erp.ridhiblockprint.info/setu` (WITH `/setu`, no slash at the end);
   - `AUTH_URL=https://erp.ridhiblockprint.info` (WITHOUT `/setu`, no slash at the end). It must be set: without it
     sign-in sends people to a wrong address;
   - `AUTH_TRUST_HOST=true`;
   - `SCHEDULER=off` (the rehearsal: nothing runs on a timer, Netlify keeps doing that);
   - every other value the same as Netlify, especially `AUTH_SECRET`, `ADDRESS_ENCRYPTION_KEY` and the Supabase addresses;
   - one setting per line, no spaces around `=`; a value with a `$` in it goes inside single quotes.
6. **Image access (Umesh):** the Droplet already signs in to GitHub's image store (ghcr.io) to pull R-one and Flowmerce. The
   same sign-in must be able to read the new private image `ghcr.io/ravikumar7357/creator-setu`. A classic token with
   `read:packages` covers it; a fine-grained token needs this package added. Checked in step 8 (the pull fails if not).
7. **GitHub (Ravi or Umesh, admin):** Settings > Environments > New environment `setu-production` (required reviewer = the
   owner, branch `main` only) and three environment secrets: `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` (same lines as in
   `flowmerce-production`), `DEPLOY_SSH_KEY` (the whole `setu_deploy` file from step 3).
8. **First image:** Actions > "Creator Setu on the Droplet — build, deploy" > Run workflow on `main`. The checks and the build
   take about 10 minutes and send nothing to the Droplet. Then approve in `setu-production`. The deploy waits up to
   5 minutes for "healthy"; if the app never comes up on the first try it is stopped, so it can't eat the Droplet's memory.
9. **Look at the logs (Umesh, sudo):** `sudo docker logs setu` should end with "Ready"; `sudo docker logs setu-ticks` must say
   "SCHEDULER is off". `sudo docker ps` shows `setu` as `(healthy)`.
10. **Go live on the address (Umesh, sudo):** `sudo bash /opt/setu/install-front-door.sh`, then open
    `https://erp.ridhiblockprint.info/setu/health` (it shows `"status":"ok"`) and `https://erp.ridhiblockprint.info/setu`.

## The rehearsal (after step 10, while Netlify is still the live site)

This copy uses the **live database**. Everything done here is real. So in the rehearsal only look, sign in and sign out:
do not send messages, create orders or import files.

- Sign in, open Today, Creators, one creator, Orders and Reports. Sign out, and check you are really signed out.
- The address bar must always keep `/setu` (no jump to `https://erp.ridhiblockprint.info/login`).
- A creator's selection or upload link shown on the page must start with `https://erp.ridhiblockprint.info/setu/`.
- The internal check, with no secret on the screen (Umesh, sudo):
  `sudo docker exec setu-ticks node -e "fetch('http://setu:3000/setu/api/cron/check',{headers:{authorization:'Bearer '+process.env.CRON_SECRET}}).then(r=>r.text()).then(console.log)"`
  Every line in `results` must say `ok`, and `addressKeyFingerprint` must be the same as on Netlify's check.

## Switch day (the droplet becomes the live site)

Pick a quiet hour that is not Monday morning, and not 07:45 to 08:15 IST (the daily job).

1. **Stop Netlify's timers.** Netlify > the site > Site configuration > Environment variables > delete `CRON_SECRET`, then
   Deploys > Trigger deploy > Deploy site (a setting only reaches the functions with a new deploy; this uses build credits).
   After it, Netlify's functions log "APP_URL (or URL) and CRON_SECRET must be set" and call nothing.
   Check it at the next 10-minute mark: Netlify > Logs > Functions > job-tick.
2. **Start the droplet's timers.** In `/opt/setu/.env` set `SCHEDULER=on`, then make it take effect:
   `sudo /opt/setu/deploy-setu.sh "$(cat /opt/setu/.last_good)"`.
   `sudo docker logs setu-ticks` now says "SCHEDULER is on", and at the next 10-minute mark (08:30 to 20:20 IST) a line
   `job-tick: 200 ...`.
   **Never have both on.** Two schedulers send the Monday email twice and run the daily jobs twice.
3. **Change the outside addresses that point at the app** (every one that holds the old address):
   - **Meta app** (developers.facebook.com > the app):
     - Facebook Login for Business > Settings > Valid OAuth Redirect URIs: add
       `https://erp.ridhiblockprint.info/setu/api/meta/callback` (keep the Netlify one until Netlify is switched off).
     - App settings > Basic: App domains add `erp.ridhiblockprint.info`; Privacy Policy URL
       `https://erp.ridhiblockprint.info/setu/privacy`; Terms of Service URL `.../setu/terms`; User data deletion URL
       `.../setu/data-deletion`. App Review was submitted with the Netlify addresses: ask before changing these while the
       review is open.
   - **Cloudflare R2** (creators' file uploads): the bucket's CORS rule, `AllowedOrigins`, add
     `https://erp.ridhiblockprint.info` (the address only, no `/setu`). Without it uploads from the new address fail.
   - **Umesh's ERP:** the address his ERP posts order updates to becomes
     `https://erp.ridhiblockprint.info/setu/api/erp/orders/<reference>` (same `ERP_SECRET`).
   - **The team:** new bookmark `https://erp.ridhiblockprint.info/setu`; drag the "Check in Creator Setu" button again from
     Add creator (the old one opens Netlify); add the phone home-screen app again.
   - Nothing to change for Amazon (SP-API), Dropbox, YouTube or the AI scoring: they never call Setu back.
4. **Links already sent to creators** (selection and upload links, the weekly email) point at
   `creator-growth-engine.netlify.app`. Keep the Netlify site up until those have been used; later it can be turned into a
   redirect to `https://erp.ridhiblockprint.info/setu`.

## Going back to Netlify (if the droplet copy misbehaves)

The data is in Supabase for both, so nothing has to be copied back.

1. Droplet: `SCHEDULER=off` in `/opt/setu/.env`, then `sudo /opt/setu/deploy-setu.sh "$(cat /opt/setu/.last_good)"`.
2. Netlify: put `CRON_SECRET` back (the old value from the office PC copy), Trigger deploy.
3. Tell the team to use `https://creator-growth-engine.netlify.app` again. The Netlify Meta return address was kept in step 3.

## Database changes (migrations)

The app **never** changes the database structure when it starts. When a release brings a new folder in `prisma/migrations/`,
run it once, **before** approving that release's deploy:

- **As today, from the office PC** (in the Setu folder, with `DIRECT_URL` in `.env`): `pnpm db:migrate`.
- **Or from the new image on the Droplet** (the image carries the schema and the migrations; `<tag>` is the commit of the
  build waiting for approval):
  `cd /opt/setu && sudo env IMAGE_TAG=<tag> docker compose run --rm --no-deps web npx -y prisma@6.19.3 migrate deploy --schema prisma/schema.prisma`
  (it downloads the Prisma tool for that run only; 6.19.3 is the version in pnpm-lock.yaml).

## The memory trial (after Switch day, normal use for a day)

Umesh runs, with sudo, a few times in the day (the last one at the end):

```
sudo docker stats --no-stream setu setu-ticks
sudo docker inspect -f '{{.State.OOMKilled}} restarts={{.RestartCount}}' setu
free -m
```

| What you see | What to do |
|---|---|
| Peak under about 450 MB, `OOMKilled=false`, `restarts=0`, the other apps normal | **Keep 640 MB.** |
| Peak above about 550 MB, or `OOMKilled=true`, or restarts | Raise `mem_limit` and `memswap_limit` to `1g` and `--max-old-space-size` to `768` in `docker-compose.yml` (after a resize if memory is short), then `sudo /opt/setu/deploy-setu.sh "$(cat /opt/setu/.last_good)"` |
| In between | Run another day, with more people using it |

## How a change reaches the Droplet

1. A pull request that touches `Creator-Setu/` runs "Creator Setu — checks": lint, type check, tests and the `/setu` build.
   Merge only when green.
2. A merge into `main` that changes `Creator-Setu/` (not its `docs/`, `droplet/`, README or the Netlify files) starts
   "Creator Setu on the Droplet — build, deploy" by itself: the same checks again, then the image.
3. The deploy waits for an approver in `setu-production` (Actions > the run > Review deployments). Approve when nobody is
   in the middle of an import, because Setu is down for about a minute while it switches. Rejecting it leaves the old image.
4. Changes to the files in this folder are NOT deployed by GitHub: copy them to `/opt/setu/` by hand (step 2), then
   `sudo /opt/setu/deploy-setu.sh "$(cat /opt/setu/.last_good)"`.

## Going back (a bad release)

- A deploy that never turns healthy goes back by itself within 5 minutes. By hand:
  `ssh -i setu_deploy deploy-setu@<host> "<older-commit-sha>"`.
- The front door: `sudo cp -p /opt/edge/rone.conf.<time>.bak /opt/edge/conf.d/rone.conf`, then
  `sudo docker exec edge-nginx nginx -t && sudo docker exec edge-nginx nginx -s reload`.
- Stop Setu only: `cd /opt/setu && sudo docker compose down` (everything else keeps running; `/setu` gives a 502).

## Safety rules

- **One scheduler.** Only Netlify's or `setu-ticks` may ever be on. `SCHEDULER` stays `off` until Switch day.
- Never add `ports:` to the containers. Never edit `/opt/edge/docker-compose.yml`. Never reuse another project's `.env`,
  deploy user or key.
- Never run `docker compose up` here without a tag: there is no `latest` image. Use `deploy-setu.sh` with a tag.
- Secrets live only in `/opt/setu/.env` (mode 600). The image and GitHub hold none.

## Not tested yet

The three shell scripts were checked for syntax only (`bash -n`). The scheduler's timetable was checked against Netlify's
three schedules on the office PC. The image was NOT built here (no Docker on the office PC): the first real build is step 8.
The compose file, the nginx rule and the workflows have not been run. A `/setu` standalone build was made on the office PC
(it compiles with no database settings, and the Prisma engine for the Droplet's Linux is included).
