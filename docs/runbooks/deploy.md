# Deploy Runbook — Personal Finance App

> **Scope:** SCP-306 (Phase 0 deploy reconciliation). Target host: **Render**
> (Web Service + managed Postgres + Render Key Value/Redis). One instance is configured
> for v1, with Redis-backed cluster primitives required before any scale-out.
> Blueprint: [`render.yaml`](../../render.yaml).

## Why this exists

The same Node process serves the API and the built client (`server/index-prod.ts`).
Run `npm run start` to launch `node dist/index.js` so authentication, sessions,
database access, and scheduled jobs are available alongside the client.

---

## Architecture in production

```
Browser ──HTTPS──> Render proxy (TLS) ──HTTP──> Web Service: node dist/index.js
                                                   ├── serves /api/*  (Express)
                                                   └── serves dist/public + index.html (SPA)
                                                          │
                                                          └──TLS──> Render managed Postgres
```

- One process. Sessions are stored in Postgres (`connect-pg-simple`), so they survive restarts.
- Redis/Render Key Value is required in production. Rate limits, shared cache/counters and AI
  usage counters must be cluster-wide before increasing instance count.
- Scheduler locks are Postgres advisory locks, not Redis keys (OPS-013). Key Value runs
  `allkeys-lru`, so nothing that coordinates work may live there. Each scheduled run holds a
  job lock and a lock for its scheduled period, a heartbeat confirms both every 30 seconds,
  and the run's journal row (`jobs`, `scheduled:<job>`) records the period in
  `idempotency_key`. A delayed tick for a period that already completed is skipped. A run
  whose lock connection dies is closed as `LOCK_LOST`, never as a success, so readiness shows
  the job stale. Connect the app to Postgres directly or through a session-mode pooler:
  transaction pooling would move the session that holds the locks.
- The blueprint keeps `numInstances: 1` for v1. Treat scaling beyond one instance as an
  operator action that requires the smoke tests below plus Redis connectivity checks.

---

## First-time setup (Render)

1. Push this branch and connect the repo to Render → **New > Blueprint**, select `render.yaml`.
   The blueprint requests the Web Service + `personal-finance-db` with PostgreSQL
   major 18 for creation. It does not prove that an existing service was upgraded;
   verify the actual service major/version separately before enablement.
2. `DATABASE_URL` is injected automatically from the database. `SESSION_SECRET` is
   auto-generated. Set the remaining secrets in the dashboard as needed (see table).
3. After the first deploy, confirm the assigned URL (e.g. `https://personal-finance-app.onrender.com`).
   If Render assigned a different subdomain, update **`CLIENT_URL`** and **`APP_URL`** to match
   and redeploy — otherwise CORS/cookies will reject the real origin.

### Environment variables

| Var | Required to boot | Notes |
|---|---|---|
| `DATABASE_URL` | yes | injected from Render Postgres; TLS enforced (see SSL below) |
| `SESSION_SECRET` | yes | ≥32 chars; `generateValue: true` in the blueprint |
| `NODE_ENV` | yes | `production` |
| `CLIENT_URL` | yes (prod) | public origin; used for CORS + secure cookies. Boot fails closed if unset in prod |
| `PORT` | provided | Render injects it; the server binds `0.0.0.0:$PORT` |
| `TRUST_PROXY` | recommended | `1` so secure cookies are set behind Render's TLS proxy |
| `APP_URL` | recommended | same as `CLIENT_URL` for v1 |
| `DATABASE_SSL` | optional | verified TLS defaults on; `false` is restricted to explicit local development or guarded tests, never production |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | optional | verification defaults to `true`; `false` is rejected |
| `DATABASE_SSL_CA_FILE` | optional | mounted PEM path from a Render Secret File |
| `DATABASE_SSL_CA_CERT` | optional | inline PEM fallback; use `\n` escapes for dashboard env vars |
| `SMTP_HOST` … `SMTP_FROM` | feature | email / weekly recap; unset ⇒ email disabled, boot OK |
| `SMTP_FROM_NAME` | optional | From display name; unset or blank ⇒ `Personal Finance App` |
| `GEMINI_API_KEY` | feature | AI assistant |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | feature | web push |
| `REDIS_URL` | yes (prod) | required production dependency; shared rate limits/cache need it. A logical DB is not eviction isolation, and durable job/AI authority belongs in PostgreSQL under the governing contracts |
| `CRON_SECRET` | optional | HTTP cron endpoints (`/api/cron/*`) |
| `PERSONAL_EXPORT_DIR` | feature (set in prod) | personal-data export files; see below. Unset ⇒ `<cwd>/private-exports/personal-data`, which is lost on every deploy and fails where the app user cannot write the working directory |
| `STORAGE_DRIVER` | no | `local` (default) or `s3`; the owner's choice (D18). See uploaded file storage below |
| `STORAGE_LOCAL_DIR` | feature (set in prod with `local`) | uploaded files. Unset ⇒ `<cwd>/private-objects`, which is lost on every redeploy of a container; must be on a persistent volume carrying a `.persistent-volume` marker |

### Personal-data export storage (`PERSONAL_EXPORT_DIR`)

Self-service exports (`POST /api/settings/privacy/export`) are durable jobs. The request answers
`202` with a `queued` row and its audit row; a worker in the app builds one ZIP file per export
(`running`, then `ready` or `failed`; the Settings page polls) and the file is served for 7 days
from the moment it is published (the manifest records `publishedAt`, stamped only after the file is
renamed into place and under the same row lock that commits the `ready` status), so a request that
waited in the queue still gets the full period. A ready export written before this change has no
`publishedAt` and keeps counting from its creation.
Each claim carries its own token, so a worker whose claim was reclaimed can neither publish nor
settle the later attempt. A worker that dies leaves a `running` row; after 15 minutes it is
requeued (at most 3 builds, then `failed`), and a timer rechecks when the earliest running claim
goes stale, so a restart does not wait for the daily sweep. The boot drain and the daily sweep
below also run queued exports, and any number of instances may do so. The file writers refuse a
root inside `uploads/` (or reaching it through a link) themselves, so the rule holds for the
worker too: such an export ends `failed` (`storage_unavailable`). Bytes are staged under a name
only the claim owns and published by an atomic rename; cleanup after an unknown commit outcome
reconciles under the export row's lock (the lock a publication holds until it commits), never
removes a committed archive, touches the shared path only while its claim still owns the row and
never touches another claim's staged bytes.
The directory must be:

- **Persistent across deploys and restarts.** A ready export whose file is gone can no longer
  be downloaded. On Render the blueprint mounts the `app-data` disk at `/var/data` and sets
  `PERSONAL_EXPORT_DIR=/var/data/personal-exports`. On a container host, mount a volume for it.
- **Owned by the app user, mode `0700`** (files are written `0600`). The app creates the
  directory at boot when its parent is writable. If you create it yourself:
  `install -d -m 0700 -o <app-user> -g <app-group> <dir>` (for a container running as uid 1000,
  `-o 1000 -g 1000`).
- **Outside `uploads/`.** The app refuses a directory inside `<cwd>/uploads`, because `/uploads/*`
  serves that tree. Use a sibling, for example `/var/data/personal-exports` next to an uploads
  volume, never a subfolder of it.

At boot the app checks the directory. If it cannot be created or written, the log shows
`Personal-data exports are unavailable: set PERSONAL_EXPORT_DIR ...` with the path and the
reason, the rest of the app starts normally, and export requests answer
`503 EXPORT_STORAGE_UNAVAILABLE` without writing a row or audit entry. Fix the mount or
ownership and restart.

**Retention job `cleanup.personal-exports`** (in-process scheduler, daily at 02:30 UTC,
advisory lock key 111) deletes, in `PERSONAL_EXPORT_DIR`:

- the file of every ready export whose 7 days (from publication, or from creation for a legacy
  export) have passed. The row stays and is marked `expired`
  (the user sees "Expired"; download answers 410), with one `DELETE` audit row
  (`entityType: data_export`, reason `retention`). If the file cannot be deleted, the row and
  audit roll back and the next run retries;
- any export file older than 24 hours that no ready export owns: `<uuid>.zip`, a legacy
  `<uuid>.json`, or a staged `<uuid>.<claim>.part` an interrupted claim left behind, such as a file
  an account erasure failed to remove after commit. Younger files are left alone, since they may
  belong to an export being created. Eligibility is rechecked under the export row's lock (the
  lock a publication holds until it commits), so a worker on any instance that is staging or
  publishing bytes for a `queued` or `running` export is never raced; those files are left to the
  worker. Nothing else in the directory is touched.

It runs under the same job and period locks as every scheduled job, and readiness reports it
stale like the others. It also drains any export still `queued` or stranded `running`.

### Uploaded file storage (`STORAGE_DRIVER`, `STORAGE_LOCAL_DIR`)

Every uploaded file (receipts and thumbnails, attachments, goal images, profile pictures,
banners, merchant logos) is stored in the ObjectStore, one checksummed object per file, listed
in the `storage_objects` table (OPS-001). Which backend runs in production is the owner's
decision (D18):

- `STORAGE_DRIVER=local` (the default). Objects go under `STORAGE_LOCAL_DIR`, default
  `<cwd>/private-objects`. That default lives on the container's own disk, so **on a container
  host every upload is lost on the next redeploy.** Set `STORAGE_LOCAL_DIR` to a directory on a
  persistent volume, owned by the app user and outside `uploads/` (the app refuses a directory
  inside `uploads/`).
- `STORAGE_DRIVER=s3` with the full `S3_*` set (`server/core/storage/config.ts`). Mixed settings
  (for example `S3_*` with the local driver) are refused.

**Marking the volume.** The app cannot tell a mounted volume from the container's own disk, so
the operator marks it once: create an empty `.persistent-volume` file in `STORAGE_LOCAL_DIR`
**on the mounted volume** (`touch <dir>/.persistent-volume`). Never create it on an unmounted
path.

**Boot log lines** (the app always starts):

- `File uploads are unavailable: check STORAGE_DRIVER and STORAGE_LOCAL_DIR (or the S3_* variables)`
  (error). The configuration is refused, or the directory cannot be created or written. Uploads
  and downloads answer `503 STORAGE_UNAVAILABLE`. Fix the setting, mount or ownership, then
  restart.
- `Uploads may not survive a redeploy: STORAGE_LOCAL_DIR has no .persistent-volume marker ...`
  (warning, production only, with the `root` it checked). Uploads work, but probably on the
  container's own disk. Mount a volume, point `STORAGE_LOCAL_DIR` at it and create the marker.

A file whose bytes no longer match the recorded sha256 answers `500 STORAGE_INTEGRITY` and is
never served.

**Moving files uploaded before OPS-001.** Older files sit under `<cwd>/uploads/` and are still
read from there until moved; nothing breaks if you do not move them. To move them, stop the
app, then run from the app's working directory, with its environment (`DATABASE_URL`,
`STORAGE_*`) and with dev dependencies installed:

```bash
npx tsx scripts/storage-legacy-move.ts                                   # dry run: counts only, changes nothing
npx tsx scripts/storage-legacy-move.ts --apply --report <report.json>   # move; <report.json> must not exist
npx tsx scripts/storage-legacy-move.ts --apply --resume --report <report.json> # continue an interrupted move
npx tsx scripts/storage-legacy-move.ts --rollback <report.json>         # undo exactly that move
```

The move copies each referenced file into the store, reads it back to check the sha256, and
writes its `storage_objects` row and a `storage_object` CREATE audit row in one transaction.
It never edits a referencing row and never deletes a file under `uploads/`. It is idempotent:
a separate run skips stored files. The apply command saves a run ID before copying, then records
that ID with each committed move. After an interruption, use the same report and environment
to resume or roll back just that run. A completed legacy report with explicit keys still
supports rollback. An old empty report lacks the information to recover its keys.
Referenced files that are gone are listed under `missing`;
paths outside `uploads/` are listed under `refused`. Keep the report somewhere private. It holds
file names, households, sizes and checksums, but no contents. Rollback deletes only the
objects and rows that move created, with a `storage_object` DELETE audit row each; reads then
fall back to `uploads/`. Before deleting an object, rollback checks the legacy file against the
recorded sha256. If the file is missing or different (for example after the pull below
removed it), it writes the object's checked bytes back first (`restored`). If the object itself
fails its check, rollback deletes nothing for that file and lists its key under `refused`.

**Erasure clean-up failures.** If account erasure cannot delete a stored file after its
transaction commits, the log shows `Account erasure could not delete a stored file; delete it
by hand` with the object key (or legacy name). The erased account also gets a `user_account`
audit row with `details.reason = "erasure_file_cleanup_failed"` listing the keys and names.
Delete those objects by hand. After a household delete, their manifest rows are already gone.

**Before pulling the commit that stopped tracking `uploads/`.** Pulling it deletes the 30
formerly tracked files from that checkout's `uploads/`. Run the move first, or restore the files
afterwards without touching the index: `git archive 28b433944 uploads | tar -x`.

---

## The deploy pipeline

Render runs these in order (configured in `render.yaml`):

| Step | Command | Notes |
|---|---|---|
| **Build** | `npm ci && npm run build` | produces `dist/public` (client) + `dist/index.js` (server bundle) |
| **Migrate** | `npm run db:migrate` (`preDeployCommand`) | applies versioned migrations before traffic shifts |
| **Start** | `npm run start` → `node dist/index.js` | binds `0.0.0.0:$PORT` |
| **Health check** | `GET /health/ready` → `200` | Render waits for this before routing traffic; the database (and Redis when configured) must answer. A stale scheduled job reports `degraded` but still `200` |

Before opening or merging a deploy change, run the repo-level readiness guard:

```bash
npm run deploy:verify
```

The guard reads `package.json` and `render.yaml`. It checks the client, Express, and
restore-replay builds, backend startup, versioned migrations, database and Redis
settings, and the `/health/ready` health check. CI runs it in the quick and verify
jobs. Run the live Render smoke tests for deployment acceptance.

### Database / migrations

- **Versioned migrations** are the source of truth. Schema lives in `shared/schema.ts`.
- To change the schema: edit `shared/schema.ts`, then `npm run db:generate` (writes a new
  file under `migrations/`), commit it, and deploy — Render's pre-deploy `db:migrate` applies it.
- **Do not use `npm run db:push` against production** — it does an imperative diff and can drop
  data. `db:push` is for local dev only.
- Pin the selected candidate's complete `migrations/meta/_journal.json` and SQL hashes,
  and verify empty/populated upgrade results on the approved protected target. Do not
  infer current schema/table counts from an older baseline result. `migrations-legacy/`
  is historical evidence, not a second migration runner.
- Constraint naming, legacy data-integrity gaps and rollback compatibility require their
  own evidence. PostgreSQL truncation is not a substitute for explicit reviewed names
  or proof of compatibility. Do not use `db:push` to work around a failed migration.

### SSL

The application pool and Drizzle migration tooling require verified TLS by default.
Production cannot disable TLS or certificate verification. Node's trusted CA store applies
unless an explicit CA bundle is configured; malformed or unreadable CA configuration fails closed.
Certificate hostname checks bind to the configured database host, including numeric endpoints.

Strict verification options:

1. Preferred: add the Render/Postgres CA PEM as a Render Secret File and set
   `DATABASE_SSL_CA_FILE` to the mounted file path.
2. Fallback: set `DATABASE_SSL_CA_CERT` to the PEM content, using `\n` escapes if entered through
   an environment-variable dashboard.
3. `DATABASE_SSL_REJECT_UNAUTHORIZED=true` is already the default; the blueprint sets it explicitly
   so the policy is visible in `render.yaml`. Never set it to `false` (rejected at boot).
4. Under explicit deployment authorization, prove the real staging target's CA/hostname and run
   the smoke checklist before production enablement. Real hosted identity evidence remains gated;
   a local TLS fixture does not establish Render connectivity. Do not disable verification to proceed.

`DATABASE_URL` accepts no query options except a single `sslmode=require` or
`sslmode=verify-full`; both retain full certificate and hostname verification. Other routing,
TLS and certificate-file URL overrides are rejected with a migration message. Configure CA
through the explicit variables above. The application and migration tooling pass explicit
connection fields to `pg`, preventing connection-string parsing from replacing TLS policy.
Passwordless URLs remain supported. Offline `npm run db:generate` needs no database credentials;
`db:migrate` requires valid connection configuration and does not inherit that generation exception.

---

## Health check

```bash
curl -fsS https://<your-app>.onrender.com/health/ready   # expect HTTP 200
# status: healthy | degraded (a scheduled job is stale) ; revision: the deployed git SHA
# scheduledJobs.jobs[]: each job's lastSuccessAt and stale flag
```

A job is stale when its last success is older than twice its interval (48 hours for a daily
job, 14 days for `recap.weekly`). A job that has never succeeded is measured from the
scheduler's first start against this database (a one-time `scheduler:started` row in `jobs`)
or the journal's first run, whichever is earlier. A fresh deploy is therefore not `degraded`
just because a job's first slot has not come round yet, and restarting the app never renews
that grace. In production, a never-run job with neither fact is stale (process start counts
only in dev and test). For the operator, `scheduledJobs.reasons` names any other cause of
`degraded`: `SCHEDULER_SWITCHED_OFF` (`NODE_ENV=production` with `SCHEDULER_ENABLED=false`,
so no process runs the jobs) or `SCHEDULER_START_UNRECORDED` (this process could not write
the start row; check the database grants on `jobs` and the "Scheduler start could not be
recorded" log).

Queued events, security e-mails among them, are not in that report. `GET /api/admin/jobs` (any
system role) carries `outbox`: `processorRunning`, `due` with `oldestDueSeconds`, and `delayed`
once something has been due for over five minutes. `undeliverable` events used up their retries,
`outcomeUnknown` e-mails were started with no recorded result (they are never resent), and
`stalled` events are unfinished but in no state the worker picks up again. Any of the last three above zero needs a look.

**Cookie/session continuity smoke:** log in, then make a second authenticated request and
confirm the session persists. A logged-out second request requires investigation of the
session/auth/proxy/cookie chain; this smoke alone does not prove database CA/hostname
validation, required dependency readiness or every possible failure cause.

---

## Rollback

1. Quarantine unsafe traffic/effects and pin the failed/current and proposed rollback
   code/config/schema identities. Preserve evidence. Do not send an older binary traffic
   until its security and data contracts are proved against the retained migrated state.
2. Prefer that exact tested compatible code revision or a reviewed forward fix. Keep
   current migration/security state. Availability of a previous provider build is not
   rollback safety or timing evidence. In particular old code must not bypass erased-user,
   token-hashing or durable session-revocation protections.
3. Do not automatically restore an old database or write inverse SQL to undo a deploy.
   That can lose accepted writes and resurrect credentials, erasures, revoked sessions
   or file versions. If recovery is necessary, follow the separately approved
   [R19 recovery contract](../reviews/completion-v2-evidence/R19/RECOVERY-PLAN.md) with
   trusted DB/object artifacts, fresh security replay, explicit targets and operator gates.
   Provider backup/PITR availability, retention and key access are unverified until captured.
4. Before any owner-authorized release, verify `/health/ready`, cookie/session continuity,
   access denial, object/hash consistency and the exact compatibility result. If no safe
   earlier binary exists, stay quarantined and forward-fix; there is no universal code-first
   or database-first rollback order that replaces this analysis.

### Restore-pending start (`RESTORE_PENDING`)

The first start on a restored database runs with `RESTORE_PENDING=true`. Until the operator
removes it and restarts, the app does no background work (no storage purge drain, export worker,
scheduler, outbox processor or cron door) and answers every request except `/health*` and
`/healthz` with `503 RESTORE_PENDING`, before any session exists. Readiness reports
`restore_pending` with **HTTP 503**, unlike `degraded`.

- **A platform health check on `/health/ready` never passes in this mode.** That is intended:
  the instance must not receive traffic. Start the restored instance outside the normal deploy
  path (on a self-managed host, start the container directly with the flag set), and do not let
  an automated deploy or rollback start a build without the flag against the restored database.
  On a managed platform whose deploy waits for `/health/ready`, expect that deploy to time out;
  check its rollback behaviour before relying on it.
- Use `/healthz` (always 200 while the process is up) to see that the process is running.
- `validateEnv` accepts only `true`, `false` or blank (blank is unset, which is off); any other
  value stops the boot.
- `npm run db:migrate` is not gated by the flag. Run migrations against a restored database only
  as a deliberate step of the recovery plan.
- Lift it only after the restore checks and the post-backup replay: remove the variable and restart.

### Post-backup replay (`AUTHORITY_LOG_DIR`)

Password changes (including forgot-password resets), confirmed e-mail address changes, two-step
changes (enrol, disable, new backup codes) and account erasures append an ids-only line to
`$AUTHORITY_LOG_DIR/authority-log.jsonl`, on the host and outside the database. Each line holds
a record id, the phase, the kind, the user id and the time: no e-mail address and no password
material. The line is written and fsynced before the change commits, so a change the log cannot
record is refused with 503.

- **Where it lives:** an absolute path on persistent storage that already exists. The app never
  creates it, so a missing mount fails instead of logging to disk a deploy throws away. Never put
  it inside the database's backup folder, `uploads/` or the object store; the app refuses the last
  two. Readiness is `unhealthy` while the log cannot be written.
- **Off-site copy:** copy the folder off the host separately (off-site custody is an open owner
  decision).

On the restored database, with the app held by `RESTORE_PENDING=true`, **before admission**:

0. Establish the log. Stop the old application first, so nothing writes to its log any more. At the
   log's source (the old host's folder, or the off-site copy if that host is lost), record its size
   and digest: `stat -c %s authority-log.jsonl` and `sha256sum authority-log.jsonl`. Keep them apart
   from the copy. Confirm that the source covers the whole time from the dump's start until the old
   application stopped; an off-site copy taken before then does not. If you cannot confirm it, stay
   quarantined. Put the copy in `$AUTHORITY_LOG_DIR` before the pending start. While
   `RESTORE_PENDING=true` the app never creates the file, and readiness is `unhealthy` until it is there.
1. Rotate `SESSION_SECRET` in the environment first. Every old cookie then fails, whatever the
   database holds.
2. Dry run: `node dist/restore-replay.js --since <dump START time> --confirm-session-secret-rotated --log-source <bytes>:<sha256> --dry-run`.
   - `--log-source` is what step 0 recorded. A log that is missing, empty, shorter than its source or
     different from it is refused, and nothing changes. Use the same value for every rerun: only the
     log's beginning is compared, because the replay itself appends to it. The report's `logSource`
     shows how many bytes were appended.
   - `--allow-missing-log` replaces it only when no security change was ever logged. A log with
     entries refuses that flag. The check proves which file this is, not that the source was complete.
   - `--since` is when the backup's dump **started**, with a zone, for example
     `2026-12-10T07:20:21Z`. `backup.sh` stamps the file name at the start. Records from up to
     10 minutes before it also count.
   - Unknown flags, a zone-less time and a future time are refused, and nothing changes.
   - The dry run shows who would be locked and who erased. `erasurePreview` gives each erasure's
     household and member count; `householdMembers: 1` means the household is deleted too.
3. Run it again without `--dry-run`, and keep the JSON report as evidence. It:
   - deletes every session row (everyone signs in again);
   - voids every challenge the restore brought back: pending e-mail changes and their links,
     e-mailed two-step codes, and unused password-reset links;
   - **locks until reset** each user whose password or two-step setting changed after the
     backup. Login asks for a reset, and only the user's own forgot-password clears it;
   - **holds for an operator** each user whose e-mail address changed after the backup, and
     each erasure the log saw start but not commit. Login says the account is on hold. Forgot-
     password sends nothing, because the restored address may no longer be theirs;
   - writes an `ACCOUNT_LOCKED` security audit row for each new lock or hold
     (`reason: restore_replay` or `restore_replay_hold`). Admin unlock refuses both with
     `409 RESTORE_LOCK`, and e-mail links are refused while either holds;
   - erases again each account whose erasure committed after the backup. One failed erasure
     does not stop the others; it is listed in `erasureFailures`.
4. Read `outcome`, which is also the exit code:
   - `complete` (exit 0): admit.
   - `unresolved` (exit 2): `unresolvedErasureUserIds` lists erasures that may have committed.
     **Do not admit yet.** Decide each one from trusted evidence (the user's request, support
     records). To apply it, rerun with `--erase-unconfirmed <userId>` (repeat the flag per user).
     To keep the account, release it (below). Then rerun until `complete`.
   - `failed` (exit 1): an erasure failed. Fix the cause and rerun.
5. Every write applies only to state not yet applied, so a second run writes no lock, timestamp
   or audit row again. Rerunning after an interruption is safe. **Never run it after admission:**
   it would sign everyone out again.
6. Remove `RESTORE_PENDING` and restart.

**Releasing a held account.** Before or after admission, once you have confirmed who the user is
out of band:

    node dist/restore-replay.js --release-user <userId> --mailbox-verified-by <check reference> \
      [--email <the address they use now>] [--keep-erasure <recordId>]... [--erasure-evidence <reference>]

The hold becomes the ordinary reset lock, so the user still proves control of the mailbox with
forgot-password.
- `--mailbox-verified-by` is required. It names your out-of-band check that the user controls
  the mailbox the reset will go to: a ticket or call reference, never the address. Without
  `--email` that mailbox is the restored address, so the check must cover it.
- Give `--email` when their address changed after the backup and the restored one is no longer
  theirs. It sets the checked address, which is recorded in the authority log like any address
  change.
- A mailbox check never settles an uncertain erasure. For each erasure the log saw start but not
  commit, decide separately from trusted evidence. To keep the account, name the record id (from
  the replay's dry run or the log) in `--keep-erasure`, with `--erasure-evidence` for that
  decision. To apply it, use the replay's `--erase-unconfirmed` instead.
- The release refuses, changing nothing, when the log is missing, holds no entry for the user, or
  any uncertain erasure of theirs is left undecided.
- The release writes `ACCOUNT_UNLOCKED` (`reason: restore_release`), listing each settled log
  entry with its decision and evidence. The replay matches them by user, entry and decision, so an
  older reset lock never counts as a decision. If the restore
turned their two-step off, they set it up again.

**Damaged or cut-short log lines.** A line that is not JSON at all is a write a crash cut short.
Such a write never committed, because its intent precedes the commit. It is skipped and listed in
`tornLines`, and the next write starts on a fresh line. A line that is JSON but not a valid record
refuses the replay. If no security change was ever logged, the file may not exist: pass
`--allow-missing-log` only once you have confirmed that.

The governing targets are **RPO <=24h and RTO <=4h**, measured through complete joint
DB/object recovery, security replay and verified readiness. These are requirements,
not current achievements. See the [recovery policy](../policies/business-continuity-disaster-recovery.md)
for timing and unresolved provider/operator evidence.

---

## Local preparation and protected rehearsals

```bash
npm ci && npm run build
npm run deploy:verify
```

These commands prepare/check source; they do not prove a deployed service or restore.
Runtime/migration tests require a separately approved synthetic target manifest and
the protected bootstrap/runner, with persisted run-marker verification. Never point
a test at an ambient developer database or create/drop an arbitrary database from this
guide. Production does not permit `DATABASE_SSL=false`, even on localhost.

A real production-mode rehearsal additionally needs verified PostgreSQL TLS, owned
Redis, HTTPS browser trust and target/egress protection; see
[R20 production profile](../reviews/completion-v2-evidence/R20/PRODUCTION-PROFILE.md).
Missing facilities remain explicit blockers. `/healthz` is liveness; use bounded
`/health/ready` and controlled failure cases for dependency evidence. The guarded local
plaintext fixture profile is separate and cannot certify production TLS.

---

## Definition of done (SCP-306)

- [ ] Current candidate's repo deploy checks pass with recorded revision/output.
- [ ] Web Service is live on Render and `GET /healthz` returns 200.
- [ ] Login/session continuity is observed across requests; proxy/cookie and actual
  database TLS identity evidence are recorded separately.
- [ ] `db:migrate` ran in pre-deploy and the schema is present.
- [ ] Exact compatible rollback/forward-fix and joint recovery were exercised, including
  security replay and measured RPO <=24h / RTO <=4h; no assumed provider backup guarantee.
- [ ] `CLIENT_URL`/`APP_URL` match the real assigned host.
