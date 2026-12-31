# 🚀 Social Media Auto-Poster SaaS — Product & Technical Specification (`websitePlan.md`)

> **Product Vision**: A full-fledged multi-tenant SaaS application allowing users to publish and schedule text, photo, video, and carousel content across multiple social media platforms simultaneously.  
> **Architecture**: Bun + Hono backend API + Vite/React frontend, PostgreSQL via Prisma (Docker-hosted) + **one independently-versioned n8n workflow per platform**, run in **n8n queue mode** (Main + autoscaled Workers behind Redis) for horizontal scale, + S3 Media Storage.  
> **Active V1 Target Platforms**: Facebook Pages, Instagram, Threads, YouTube (Shorts & Videos), Pinterest.  
> **Deferred to V2**: Reddit, X (Twitter), LinkedIn, Tumblr, Blogger.
>
> **Note on Pinterest**: pulled forward from the original V2 deferral list (Sep 2026) — business account access and Developer app registration are in progress. Its Developer App is currently pending Pinterest's manual review (submitted Sep 2026); see §5 for why this blocks the integration the same way YouTube's audit gate does.
>
> **Note on stack (finalized Sep 10, 2026)**: earlier drafts of this doc called the stack "MERN" loosely (Node/Express + React); that's now superseded — see the **Backend Tech Stack** table in §1 for the actual finalized runtime/framework/DB/queue choices and the reasoning behind each. The Section 7 schema remains relational PostgreSQL either way.

---

## 📑 Table of Contents

1. [High-Level System Architecture](#1-high-level-system-architecture)
2. [OAuth 2.0 Integration Strategy (User Experience)](#2-oauth-20-integration-strategy-user-experience)
3. [Media Management & S3 Storage Strategy](#3-media-management--s3-storage-strategy)
4. [Post Composer & Pre-Posting Validation Rules](#4-post-composer--pre-posting-validation-rules)
5. [n8n Execution Engine & Webhook Architecture](#5-n8n-execution-engine--webhook-architecture)
6. [Notification & Reporting System](#6-notification--reporting-system)
7. [Database Schema Design](#7-database-schema-design)
8. [Implementation Roadmap](#8-implementation-roadmap)
9. [App Authentication, Sessions & Workspaces](#9-app-authentication-sessions--workspaces)
10. [Multi-Posting (Post Groups) & Scheduling](#10-multi-posting-post-groups--scheduling)

---

## 1. High-Level System Architecture

The application decouples the user-facing web interface and scheduling logic from the platform API execution logic. The Bun/Hono backend owns **all** orchestration — auth, credential storage, rate limiting, and fan-out. n8n holds **no orchestration logic of its own**: it is a fleet of thin, per-platform, stateless workflows triggered by webhook, running in **queue mode** so it can scale horizontally under Kubernetes.

> Multi-platform parallelism is achieved by the **backend firing N parallel webhook calls** (one per selected platform, via `Promise.allSettled`) — not by branching inside a single n8n workflow. This keeps each platform's logic, versioning, retries, and rate limits isolated.

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                 SAAS FRONTEND (REACT)                                  │
│   - User Auth (Google / Email)            - Post Composer & Media Cropper              │
│   - Integration Settings (Connect Buttons)- Post History, Reports & Error Center       │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                          SAAS BACKEND (NODE/EXPRESS API)                               │
│   - OAuth 2.0 Handlers (Meta, Google)     - Post Validation & Database (PostgreSQL)    │
│   - Encrypted Credential Vault            - Per-Platform Rate Limiter (token bucket)   │
│   - S3 Media Upload Manager               - Fan-Out Dispatcher (Promise.allSettled)    │
│   - Result Aggregator & Callback Receiver - decrypts token + builds payload PER CALL   │
└──────────────────────┬─────────────────────────────────────────▲───────────────────────┘
                       │ 1. N parallel POST webhook calls          │ 4. N callback POSTs
                       │    (one per platform; payload holds       │    (one per platform;
                       │    only that platform's data + token)     │    SUCCESS/FAILED + id)
                       ▼                                          │
┌───────────────────────────────────────────────────────────────┴────────────────────────┐
│                    n8n — ONE WORKFLOW PER PLATFORM, QUEUE MODE (K8S)                    │
│                                                                                          │
│  n8n-main (1+ replicas)          Redis (job queue)         n8n-worker (autoscaled/KEDA) │
│  - receives webhook              - holds queued jobs        - pulls job + workflow      │
│  - pushes {workflowId, payload}    {workflowId, payload}      definition from Postgres  │
│    to Redis, returns 202                                     - executes it, POSTs        │
│                                                                 result back to backend    │
│                                                                                          │
│  Workflow definitions shared via Postgres:                                              │
│  facebook-poster | instagram-poster | threads-poster | youtube-poster                   │
│  (each independently versioned; FB node/IG 2-step/Threads 2-step/S3→YT upload)          │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

**Why queue mode + K8s**: `n8n-main` and `n8n-worker` are stateless copies of the same n8n app — neither "owns" a workflow. Workflow JSON lives centrally in Postgres. `n8n-main` is the receptionist: it accepts the webhook and pushes `{workflowId, payload}` onto Redis. Any free `n8n-worker` picks the job up, reads the workflow definition, and executes it. KEDA autoscales the number of worker replicas based on Redis queue depth, so throughput scales with load rather than being capped by a single sequential queue. Workers need shared storage (S3) for any binary data touched mid-workflow, since local worker disk isn't shared across replicas.

**The real ceiling is platform API rate limits** (Meta Graph API, YouTube quotas), not n8n/K8s compute — this is why the rate-limiter layer lives in the backend *before* dispatch, not inside n8n.

### Backend Tech Stack (finalized Sep 10, 2026)

| Layer | Choice | Why |
|-------|--------|-----|
| Runtime | **Bun** | Native S3 client, native (experimental) Redis client, fast startup; Prisma driver-adapter compatibility confirmed firsthand on a prior project. |
| Web framework | **Hono** over Elysia/Encore | Elysia is Bun-only in spirit (Eden client, perf claims tied to Bun's engine); Hono gives the same modern DX (Zod validation, OpenAPI, native WS/SSE) while staying runtime-portable (Bun/Node/Deno/Workers) — a hedge given the backend also leans on Node-ecosystem packages (BullMQ, AWS-style SDKs) that are more battle-tested under Node than Bun. Encore ruled out outright — it wants to own infra provisioning (its own Postgres/Pub-Sub/cron abstractions), which conflicts with the self-managed Docker Postgres + Redis already chosen here. |
| Database / ORM | **Docker-hosted PostgreSQL + Prisma**, via a driver adapter (`@prisma/adapter-pg`) rather than Prisma's default Rust query-engine binary | Confirmed working under Bun firsthand; the driver-adapter path avoids native-binary/Bun edge cases entirely by talking to Postgres through a pure-JS driver. |
| Frontend | **Vite + React** | Plain SPA, calls the Hono API directly — no SSR/full-stack framework needed since the backend already owns real long-running processes (job queue, SSE server) that don't fit a serverless/edge-first framework's request model anyway. |
| Background job queue | **BullMQ + ioredis** (confirmed primary, Sep 11 2026) | Drives the Threads/Pinterest sliding-window token-refresh scheduler and dispatch retries — a reliability-critical piece, best served by BullMQ's years of production hardening (stall recovery, crash-safe retries) rather than a ~1-year-old, single-maintainer alternative. **Spike test passed** — see "BullMQ/ioredis-under-Bun Spike Test Results" below; the risk flagged on Sep 10 is resolved. |
| Job queue fallback | **`bunqueue`** (SQLite/Postgres-backed, BullMQ-compatible API, no Redis) — evaluated, **not needed**; the primary spike test passed cleanly, so this is kept only as a documented escape hatch (its BullMQ-compatible API keeps migration cost low) rather than an active contingency. |
| Pub/Sub (live updates) | **Bun's native Redis client** | Good fit for the simple publish/subscribe traffic behind the SSE/WebSocket live-status layer (§6). Bun's own docs mark this feature **experimental** — wrap it behind a thin interface so it can be swapped for `ioredis`'s pub/sub (already in the dependency tree via BullMQ) with a one-file change if reliability issues show up, rather than hard-wiring it everywhere. |
| Object storage | **S3**, via Bun's native S3 client (Zig-based, no `@aws-sdk/client-s3` dependency needed) | Covers the backend's own media handling (composer uploads, presigned URLs). **Evaluated and rejected UploadThing** as an alternative — it's a DX wrapper built *on top of* S3, not a replacement (no BYO-bucket, closed-source backend, weaker compliance posture), and it offers no capability the S3→YouTube streaming-relay fix (§3) actually needs — that fix is a plain Node.js streaming Code node running *inside n8n's own process* (not Bun, not our backend), so it only needs a URL it can issue a streaming GET against — which a presigned S3 URL already provides regardless of which client generated it. |

### BullMQ/ioredis-under-Bun Spike Test Results (Sep 11, 2026)

A standalone Bun scaffold (`trialBun/`) exercised the exact reliability properties BullMQ was chosen for (§1 table above), against a local Redis. All scenarios passed:

| Scenario | Result |
|----------|--------|
| Round-trip (add job → worker processes → `job.waitUntilFinished` resolves) | ✅ |
| Crash recovery (`SIGKILL` a worker mid-job; a second worker's stall detection picks it up and completes it) | ✅ |
| Repeatable jobs (`upsertJobScheduler`/`removeJobScheduler` — the mechanism behind the §6 video-status poller) | ✅ |
| Retry + exponential backoff (fail twice, succeed on 3rd, increasing delay between attempts) | ✅ |
| Concurrency (`concurrency: 5`, 20 jobs, no cross-job data contamination) | ✅ |
| Graceful shutdown (`worker.close()` mid-job lets the in-flight job finish rather than dropping it) | ✅ |
| `QueueEvents` (`completed`/`failed`/`progress` delivered correctly) | ✅ |

**Implementation pattern to carry into the real backend**: pass a plain `{ host, port }` options object to each `Queue`/`Worker`/`QueueEvents` instance rather than one shared `ioredis` instance — BullMQ then sets `maxRetriesPerRequest` correctly per client type on its own, and this is also BullMQ's own recommendation (don't share one blocking connection across multiple Worker/QueueEvents instances).

**Conclusion**: `ioredis` under Bun behaves correctly for every property the job-queue layer depends on (§5's video poller, §7's token-refresh scheduler, dispatch retries). No further verification needed before scaffolding the real backend; `bunqueue` fallback is not being activated.

---

## 2. OAuth 2.0 Integration Strategy (User Experience)

Users **never** manually copy/paste Developer App IDs, Secrets, or Access Tokens. The SaaS app uses standard OAuth 2.0 flows to authenticate users, one flow per platform.

### User Flow: "Connect Account"
1. In the SaaS Dashboard under **Integrations**, the user clicks `[Connect Facebook / Instagram]`, `[Connect Threads]`, `[Connect YouTube]`, or `[Connect Pinterest]`.
2. The web app redirects (or opens a popup) to the platform's official OAuth consent screen.
3. The user authorizes the SaaS application to manage their accounts.
4. The platform redirects back to the SaaS backend callback URL (`/api/auth/{platform}/callback`) with an authorization `code`.

### Backend OAuth Exchange & Token Harvesting Flow (general shape, all platforms)

```
User Click ──> OAuth Consent ──> Backend Callback (with Code) ──> Exchange Code for Token ──> Fetch IDs ──> Save Encrypted to DB
```

**What runs where** (same split for every platform below): steps 1-3 above happen entirely on the platform's own servers — we never see the user's password, and there's no code to write for the consent screen itself, just the URL that opens it and a callback route to catch the redirect. Everything from "Exchange Code for Token" onward is our backend calling the platform's API **server-to-server** (no browser involved) — code exchange, long-lived/refresh-token handling, ID harvesting, encryption, and storage are all backend work.

### 2.1 Facebook (Meta Graph API)

- **Authorization URL**: `https://www.facebook.com/v21.0/dialog/oauth`
- **Scopes**: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_manage_engagement`, `business_management`
- **Code → short-lived token**: `GET https://graph.facebook.com/v21.0/oauth/access_token?client_id&redirect_uri&client_secret&code`
- **Short-lived → long-lived (60-day) exchange**: `GET /oauth/access_token?grant_type=fb_exchange_token&client_id&client_secret&fb_exchange_token={short_token}`
- **Account harvesting**: `GET /me/accounts?fields=id,name,access_token,instagram_business_account{id,name}` using the long-lived **user** token — returns the Facebook Page ID + Page access token, and the linked Instagram Business Account ID (see §2.2).
- **Refresh shape**: `NONE` — the returned Page access token is effectively non-expiring as long as the user token/session stays valid; no background refresh job needed (§7).
- **Gotcha**: `pages_manage_posts` etc. are restricted permissions — requires Meta **App Review** before working for any account beyond added testers/admins.

### 2.2 Instagram — **two independent connection methods** (confirmed built Sep 17, 2026)

Unlike every other platform in this section, Instagram can be connected **two different ways**, and both are implemented (`lib/facebook.ts`+`routes/auth/facebook.ts` for the first, `lib/instagram.ts`+`routes/auth/instagram.ts` for the second). They can both end up pointing at the *same* physical Instagram Business/Creator account, but each issues a token valid on a **different Graph API host** — this distinction is load-bearing, not cosmetic (see the `ConnectedAccounts.connection_method` note in §7 and the `graph_host` field in §5's Instagram payload).

**Method A — Facebook Login (`connectionMethod: FACEBOOK_PAGE`)**
- Rides entirely on the Facebook OAuth dialog in §2.1 — **no separate consent screen**. Requires the user's Instagram account to be a Business/Creator account linked to a Facebook Page.
- **Additional scopes**: `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments` (optional, for later comment moderation)
- **Harvesting**: same `/me/accounts` call as §2.1, using its `instagram_business_account{id,name}` field — no separate token; the Instagram row is stored with the **same Page access token** as the Facebook Page it's linked to.
- **Token host**: valid only against `graph.facebook.com`.
- **Refresh shape**: `NONE`, same as Facebook — Page token is effectively non-expiring.
- **Gotcha**: `instagram_content_publish` is a restricted permission requiring **App Review + Business Verification** — file this alongside the Pinterest/YouTube review dependencies already tracked in §5.

**Method B — Instagram Login (`connectionMethod: INSTAGRAM_LOGIN`)**
- A genuinely separate Meta OAuth product — no Facebook Page in the loop at all. User authorizes directly against Instagram.
- **Authorization URL**: `https://www.instagram.com/oauth/authorize`
- **Scopes**: `instagram_business_basic`, `instagram_business_content_publish`
- **Code → short-lived token**: `POST https://api.instagram.com/oauth/access_token` (form-urlencoded: `client_id`, `client_secret`, `grant_type=authorization_code`, `redirect_uri`, `code`)
- **Short-lived → long-lived (60-day) exchange**: `GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret&access_token={short_token}`
- **Harvesting**: `GET https://graph.instagram.com/me?fields=user_id,username` using the long-lived token.
- **Token host**: valid only against `graph.instagram.com` — **not** interchangeable with a Method A token, even for the same underlying account.
- **Refresh shape**: `SLIDING_WINDOW` — unlike Threads' "renew in place" call shape, no refresh-endpoint call is wired up yet; the dispatch layer (§5) fails fast with a clear error if the token is within 24h of `token_expires_at`, rather than proactively refreshing. A background refresh job is a follow-up, not yet built.
- **Gotcha (bug found + fixed Sep 17, 2026)**: because both methods can resolve to the same `platform_account_id`, the original `ConnectedAccounts` unique key (`user_id, platform, platform_account_id`) let connecting via one method silently overwrite the other method's token — a Method B connection would clobber a Method A row with a token that only works on a different host, producing `OAuthException 190` at dispatch time. Fixed by adding `connection_method` to the unique key (§7) so both can coexist as separate rows; the frontend surfaces a "duplicate account, connected via two methods" toast when this happens rather than hiding it.

### 2.3 Threads (Threads API — separate Meta surface from Graph API) — **implemented Sep 21, 2026, unblocked Sep 23, 2026**

> **Update (Sep 23, 2026):** the Sep 22 redirect-URI save blocker (§2.3 changelog below) cleared — the Meta App Dashboard now accepts the Valid OAuth Redirect URI for the "Access the Threads API" use case, and a real Threads account has connected end-to-end through this flow for the first time. See the changelog entry below for what testing this surfaced (a frontend bug, unrelated to the OAuth code itself) and the new `CAROUSEL` media type built the same day.

Built as `lib/threads.ts`/`routes/auth/threads.ts`, on the same Meta App as §2.1's `META_APP_ID` but with its own `THREADS_APP_ID`/`THREADS_APP_SECRET` credential pair (its own product, own OAuth dialog) — same relationship §2.2 Method B has to §2.1. Threads posting is tied to the authenticated user's own token (`/me/threads`) — unlike Facebook/Instagram there's no Page/Business ID to resolve, so `ConnectedAccounts.connection_method` gets a third value, `THREADS_LOGIN`, purely for consistency with the Instagram naming — Threads only ever has this one connection path.

- **Authorization URL**: `https://threads.net/oauth/authorize`
- **App config**: requires adding the "Threads API" use case to the Meta app — separate from the "Facebook Login for Business" use case used in §2.1/§2.2. The connecting Meta account must be added as a **Threads tester** on the app until it clears review.
- **Scopes actually requested**: `threads_basic`, `threads_content_publish` (the optional insights/replies scopes from the original draft aren't requested — not needed for posting).
- **Code → short-lived token**: `POST https://graph.threads.net/oauth/access_token` (`client_id`, `client_secret`, `grant_type=authorization_code`, `redirect_uri`, `code`) — valid ~1 hour.
- **Short-lived → long-lived (60-day) exchange**: `GET https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret&access_token={short_token}`
- **Refresh before expiry**: `GET https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token={long_token}` — extends another 60 days; token must be ≥24h old to refresh. `lib/threads.ts` exports `refreshLongLivedToken()` for this, but like Instagram Login (§2.2 Method B) there's no background job calling it yet — the dispatch layer just fails fast if `token_expires_at` is within 24h, same `TOKEN_EXPIRY_BUFFER_MS` pattern as Instagram.
- **Refresh shape**: `SLIDING_WINDOW` — renews the *same* access token in place (no separate `encrypted_refresh_token`); a scheduled backend job must call this proactively before the 60-day window closes (§7).
- **Gotcha**: this is its own token, not reused from §2.1/§2.2 — a distinct `ConnectedAccounts` row/refresh cycle from the Meta Page-token model.

### 2.4 YouTube (Google OAuth 2.0 / YouTube Data API v3)

- **Authorization URL**: `https://accounts.google.com/o/oauth2/v2/auth`
- **Scopes**: `https://www.googleapis.com/auth/youtube.upload` (minimum for posting)
- **Required consent-request params**: `access_type=offline` (or no refresh token is issued at all) + `prompt=consent` (forces Google to re-issue a refresh token even on repeat consent — otherwise only granted on the very first authorization, which silently breaks reconnect flows).
- **Code → tokens**: `POST https://oauth2.googleapis.com/token` (`code`, `client_id`, `client_secret`, `redirect_uri`, `grant_type=authorization_code`) → `access_token` (~1hr) + `refresh_token` (long-lived, no fixed expiry).
- **Refresh**: `POST /token` with `grant_type=refresh_token&refresh_token={token}` — no re-consent needed, called right before use.
- **Refresh shape**: `ON_DEMAND` — no background job; backend exchanges `encrypted_refresh_token` for a fresh access token immediately before each upload call (§7).
- **Gotcha**: OAuth itself works fine in dev/testing regardless of the separate **upload-audit gate** already documented in §5 case 3 — that gate caps upload *volume*, not the OAuth connect flow.
- **Implemented Sep 23, 2026** (`lib/youtube.ts`, `routes/auth/youtube.ts`, `service/youtube-token.ts`): own `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` ("Web application" OAuth client in a Google Cloud project with YouTube Data API v3 enabled), redirect URI `<PUBLIC_BACKEND_URL>/api/auth/youtube/callback`, new `ConnectionMethod.YOUTUBE_LOGIN`. Deviations from the plan above:
  - **Scopes are `youtube.upload` + `youtube.readonly`**, not upload alone — upload-only can't read anything back, and the backend needs `channels.list?mine=true` at connect time (resolves channel id/title → `platform_account_id`/`account_name`) and `videos.list?part=status` for the post-upload poller (§6).
  - **Callback rejects two silent-failure cases** with their own frontend error toasts: Google's granular consent letting the user untick the upload scope (`youtube_connect_missing_scope` — would otherwise "connect" and then 403 on every post), and a Google account with no YouTube channel (`youtube_connect_no_channel`).
  - **`ON_DEMAND` refresh** lives in one function, `getFreshYouTubeAccessToken()`: reuses the stored access token while it has >5 min left (no network call), otherwise exchanges the refresh token and persists the new access token + `token_expires_at`. Called from both the dispatch path and the video-status poller. The refresh token itself is never rotated.
  - **Revocation handling**: an `invalid_grant` from Google (user revoked access, password change, or the 7-day refresh-token expiry Google applies while the consent screen is in **Testing** mode) nulls `encrypted_refresh_token`; `GET /api/integrations` reports `needsReconnect: true` for an `ON_DEMAND` row with no refresh token, which drives the dashboard's existing Reconnect button.
  - **Testing-mode gotchas**: every Google account used to connect must be added under Google Auth Platform → Audience → Test users (else `Error 403: access_denied`), and connections expire weekly until the app is published/verified. Unaudited projects also can only upload **private** videos, whatever `privacyStatus` is sent — another reason to file the §5 case 3 audit early.

### 2.5 Pinterest (API v5)

- **Authorization URL**: `https://www.pinterest.com/oauth/`
- **Scopes**: `boards:read`, `boards:write`, `pins:read`, `pins:write`, `user_accounts:read`
- **Code → tokens**: `POST https://api.pinterest.com/v5/oauth/token`, HTTP Basic Auth (`app_id:app_secret`, base64), form body `grant_type=authorization_code&code&redirect_uri` → `access_token` (30-day expiry) + `refresh_token` (~365-day validity — verify at implementation time, Pinterest has changed this window before).
- **Refresh**: same endpoint, `grant_type=refresh_token&refresh_token={token}`.
- **Board resolution**: no auto-harvest step like Meta's `/me/accounts` — after connect, call `GET /v5/boards` and have the user pick a destination board (or default to their main board); Pinterest has no single "primary account" concept the way a Facebook Page does.
- **Refresh shape**: `SLIDING_WINDOW` — but unlike Threads, this one *consumes* `encrypted_refresh_token` to mint a brand-new access token (closer to Google's model) rather than renewing in place; same proactive scheduled job as Threads, different call shape inside it (§7).
- **Gotcha**: gated by the Developer App review + Trial-vs-Standard access split already documented in §5 case 4 — Trial access has materially lower rate limits even once OAuth is fully wired up.

---

## 3. Media Management & S3 Storage Strategy

All images and videos uploaded by users are stored in an **S3 Bucket**, accessed from the backend via **Bun's native S3 client** (see the Backend Tech Stack table in §1 — no `@aws-sdk/client-s3` dependency needed).

### Per-Platform Media Fitting (Crop / Pad / Preview) — planned Sep 23, 2026, not built

**Problem (seen in real testing across platforms):** the same photo/video posted to different platforms/surfaces renders differently, because each surface expects a different aspect ratio. A mismatch leads to one of three things: the platform **crops** it (subject cut off), **pads** it (black/white bars), or **rejects** it outright (Instagram errors on out-of-range ratios). Goal: every post fits its target surface cleanly, with the user in control.

**Reference targets** (re-verify against each platform's current docs at build time, since these change):

| Surface | Aspect ratio | Recommended size |
|---|---|---|
| IG feed / carousel | 4:5 – 1.91:1 (4:5 best) | 1080×1350 |
| IG / FB Story, IG Reels, YT Shorts | 9:16 | 1080×1920 |
| FB feed | 4:5 – 1.91:1 | 1080×1350 |
| LinkedIn | 1.91:1 – 4:5 | 1200×627 / 1080×1350 |
| Threads | flexible; 4:5 displays best | 1080×1350 |
| YouTube video | 16:9 | 1920×1080 |

Gotcha: Instagram crops **every carousel item to the first item's aspect ratio**, so the cropper must enforce one ratio across a carousel.

**Decisions:**
* **Not an LLM.** Resizing/cropping is deterministic work, and an LLM is slow, expensive and unreliable for it. Use `sharp` (images) and `ffmpeg` (video). "AI" is used only where it adds real value (smart crop placement, optional outpainting — see below).
* **Keep one master file and store per-platform crop settings, not copies.** The original upload stays untouched in S3. Each target (e.g. `INSTAGRAM/STORY`, `THREADS/POST`) stores only `{ x, y, w, h, mode: "crop" | "blur_pad" }` in relative 0–1 coordinates. It's non-destructive, so users can re-edit anytime, and the actual files are rendered on demand.
* **Smart default crop.** Images: `sharp`'s attention/entropy strategy (`position: sharp.strategy.attention`), `smartcrop.js`, or face detection. Video: center crop to start; subject-tracking reframing (MediaPipe AutoFlip-style) as a later upgrade for 16:9 → 9:16.
* **Per-platform preview grid + user adjust.** The composer shows how the media will look on each selected platform. Each tile opens a ratio-locked cropper (`react-easy-crop` or `Cropper.js`) so the user can drag/zoom. Stories/Reels/Shorts previews overlay a **safe zone** (the top and bottom ~14% are covered by platform UI).
* **Blurred-background padding instead of black bars.** When the user doesn't want to crop (e.g. a wide group photo into a 9:16 story), the media sits on a blurred, zoomed copy of itself. Easy in both `sharp` and `ffmpeg`.
* **Render in a worker at publish time** (§12.5 refines this: rendered right after the post is created, and publish waits for it). A BullMQ job reads the master + crop settings, runs `sharp`/`ffmpeg`, writes each version to S3, and sends that version's URL to the platform's n8n workflow. Video rendering goes in its **own queue** (ffmpeg is CPU-heavy) and can later scale on queue depth via KEDA (§5), separately from the API.
* **Optional, later — generative outpainting** to extend backgrounds instead of cropping/padding. The results look great, but it costs real money and can invent strange details, so it's offered as a premium feature, not the default.

**Build order:**
1. **Now (pre-S3, works with today's public-URL input):** probe media dimensions before dispatch (`probe-image-size` for images, `ffprobe` on the URL for video), compare against each selected platform's allowed range, and warn in the composer (e.g. "This is 16:9 — Instagram Story will crop it"). Rough previews via CSS `object-fit: cover` on the hosted URL (no pixel reads, so no CORS issues).
2. **After S3 upload lands:** cropper UI + stored per-platform crop settings (new column/table keyed by post + platform + surface).
3. `sharp`/`ffmpeg` render worker + its own BullMQ queue; dispatch sends the rendered-version URLs.
4. Smart crop defaults, AutoFlip-style video reframing, optional outpainting.

### How S3 Solves the YouTube Binary Requirement vs. Meta Public URLs

| Platform | Required Format | S3 Solution |
|----------|-----------------|-------------|
| **Facebook / Instagram / Threads** | Publicly accessible URL | Backend generates direct public/presigned S3 URL (`https://bucket.s3.amazonaws.com/media/file.mp4`). Meta downloads directly from S3. |
| **YouTube Data API** | Binary File Stream (`data` field) | Inside n8n, the **AWS S3 Node** (or `HTTP Request` node set to *File* format) downloads the S3 video into n8n binary memory/disk, then passes it directly into the `YouTube` upload node. |

> ⚠️ **Known scaling gap — confirmed by real testing (Sep 2026), not yet fixed:** `youtube-poster`'s current `Download Video` → `Merge` → `Upload Video Binary` pattern fully downloads the video into n8n binary storage *before* a single byte is sent to YouTube — total time ≈ download time + upload time, not overlapped. Fine for small test clips, but for large user videos this adds real wall-clock latency and (until `N8N_DEFAULT_BINARY_DATA_MODE=filesystem` is set — patched Sep 8 in the dev env) risked OOM-crashing the worker, since n8n holds binary data in memory by default. **The real fix is a streaming relay**, not a bigger box: replace the two `HTTP Request` nodes with a single **Code node that pipes the S3 GET response stream directly into the YouTube PUT request stream** (Node.js raw `http`/`https`, not the built-in HTTP Request node, which can't start its output until the full response lands) — bytes move S3→YouTube without ever being fully buffered in n8n, cutting transfer time roughly in half and removing the memory ceiling entirely. **Do this before launch supports real (non-test) video sizes** — revisit when building out Phase 3's YouTube workflow for production.
>
> **Note (Sep 10, 2026):** this fix is entirely independent of which storage client the *backend* uses (Bun's native S3 client, raw AWS SDK, or otherwise) — it's a Code node running *inside n8n's own Node.js process*, which only needs a URL it can issue a streaming GET against. A presigned S3 URL already satisfies that. UploadThing was evaluated as a possible object-storage alternative and rejected for this reason among others: it's a DX layer built on top of S3 (not a replacement), offers no capability this fix needs, and adds real downsides (no BYO-bucket, closed-source backend, weaker compliance posture) for zero gain here.

### Streaming-Relay Decision — planned for LinkedIn video, blocked on S3 (Sep 22, 2026; revised same day after the multi-part upload fix landed)

**Status: planned, not built. S3 now exists (§11); build steps are in §15 (Sep 30), which proposes a chunked relay instead of the raw pipe described below.** `linkedin-poster.json` currently uses a `Download` → `Merge` → `Split Video Into Parts` → `Upload Binary` pattern (see §5's `linkedin-poster` notes / `history.md` Session 24) for its video branch, and the plain `Download` → `Merge` → `Upload Binary` pattern (no splitting needed) for images. Once an S3 bucket exists (Phase 2 roadmap item, currently blocking — no AWS account provisioned yet), the streaming-relay fix will be applied **video only**, one platform at a time, LinkedIn then YouTube (or vice versa — whichever's S3 wiring lands first). Decisions locked in:

* **Video only, not image.** Images are small enough that the download-then-upload pattern's extra latency/memory pass is negligible; the complexity and error-handling cost of a hand-rolled streaming Code node isn't worth it there. Video is where large files make the double I/O pass actually expensive, so that's the only branch getting rebuilt. Image branches (`LI Download Image` → `Merge Image Upload` → `LI Upload Image Binary`, and YouTube's equivalent) stay on the plain `HTTP Request` pattern.
* **Revised shape of the change (Sep 22 update):** the real, tested `linkedin-poster.json` now confirms LinkedIn caps every upload part at exactly 4,194,304 bytes (4 MiB) — `initializeUpload` always returns one `uploadInstructions` entry per part, each with its own `firstByte`/`lastByte` range, even for a single-part upload. That reshapes the relay from "one whole-file stream" into **one stream per part**, matched 1:1 to those ranges, which is a better fit for S3 anyway:
  * `Init Upload` (unchanged) returns `uploadInstructions[]`.
  * Replace `Split Video Into Parts` (which currently buffers the *entire* file via `getBinaryDataBuffer` before slicing) with a **Code node that loops over `uploadInstructions[]` and, per part, issues an S3 **ranged GET** (`Range: bytes=<firstByte>-<lastByte>`) and pipes that response directly into that part's PUT** (`sourceRes.pipe(putReq)`, raw Node `http`/`https`) — so at most one part's worth of bytes (≤4 MiB) is ever in memory at once, regardless of total video size. This removes the "buffer the whole file first" step entirely, not just the final PUT.
  * Each part's relay must still capture the PUT response's `ETag` header itself (a raw `http.request` doesn't get n8n's Full-Response-mode header capture for free) and emit it in order, so the existing `Collect Video Part ETags` node (or an equivalent step folded into the relay) can still build the `uploadedPartIds` array `finalizeUpload` needs — this part of the already-built multi-part logic carries over unchanged, only the *source* of each part's bytes changes from "slice of an in-memory buffer" to "ranged S3 stream."
  * S3 range requests are a native, well-supported feature (`Range` request header, `206 Partial Content` response) — no extra S3-side work needed beyond generating one presigned URL for the object and reusing it with a different `Range` header per part.
* **Follow redirects.** Raw `http`/`https` don't auto-follow redirects the way n8n's `HTTP Request` node (axios/got-based) does, and presigned S3 URLs/CDN fronts can redirect. Decided to build redirect-following into the relay Code node from the start rather than ship it broken and find out later — the added complexity is small (a loop re-issuing the GET against `location` on 3xx) compared to debugging a silent failure in production. Redirects must be re-issued with the same `Range` header each time.
* **Requires `NODE_FUNCTION_ALLOW_BUILTIN: "http,https,url"`** on the n8n container — Code node sandbox blocks `require()` of Node builtins by default. This is container-wide, so it loosens the sandbox for every workflow's Code nodes, not just the relay ones — acceptable since this is a self-hosted single-tenant n8n instance. (This is the one piece of the existing multi-part fix that streaming would newly require — the current buffered version deliberately avoids this via `this.helpers.getBinaryDataBuffer`/`prepareBinaryData`, which don't need it.)
* **Known remaining risks to handle in the implementation, not just the plan:** (1) manual error handling — no built-in retry/continue-on-fail UI like `HTTP Request` gets, so the Code node needs explicit `sourceRes`/`putReq` error listeners and non-2xx detection, per part; (2) no mid-execution binary preview in the n8n UI for debugging; (3) each part's `Content-Length` on the PUT side is always known upfront (`lastByte - firstByte + 1`), unlike the whole-file case — so the earlier chunked-transfer-encoding fallback concern mostly goes away for LinkedIn specifically, though it would still apply if this pattern is reused for YouTube's single-stream resumable upload.
* **Build order:** both `linkedin-poster.json` and `youtube-poster.json` get this fix eventually — LinkedIn's version is inherently part-based (per above), YouTube's resumable upload is a single stream with no server-imposed part size, so YouTube keeps the original whole-file relay design from the initial Sep 2026 decision. Deliberately not building either until a real S3 bucket + presigned URLs exist to test against, rather than relaying from arbitrary test URLs.

---

## 4. Post Composer & Pre-Posting Validation Rules

Before sending data to n8n, the Web App enforces platform-specific validation rules directly in the post composer to prevent API failures.

### Rule Validation Matrix

| Platform | Text Limit | Photo Constraints | Video Constraints | Carousel |
|----------|------------|-------------------|-------------------|----------|
| **Facebook** | 63,206 chars | JPG/PNG/WEBP | MP4/MOV, up to 4GB | Supported |
| **Instagram** | 2,200 chars, 30 hashtags | Aspect ratio: 1:1, 4:5, 9:16 | Reels: 9:16, max 90s (recommended) | Up to 10 items |
| **Threads** | 500 chars | JPG/PNG/WEBP | MP4/MOV, max 5 minutes | Up to 10 items |
| **YouTube** | Title: 100, Desc: 5,000 | N/A (Thumbnail only) | **Shorts**: 9:16, ≤60s + `#Shorts`<br>**Standard**: 16:9 landscape | Not Supported |

If a user selects an invalid combination (e.g. attempting to upload a 3-minute video to Instagram Reels or a text-only post to YouTube), the frontend composer disables the platform selector and displays a helpful guidance tooltip.

---

## 5. n8n Execution Engine, Queue Mode & Scaling

n8n holds **one workflow per platform** (`facebook-poster`, `instagram-poster`, `threads-poster`, `youtube-poster`), each independently versioned and each triggered by its own webhook. A post targeting multiple platforms results in **multiple parallel webhook calls from the backend**, not one call with a `platforms` array — this is a deliberate change from the earlier single-workflow design, made to keep per-platform logic, retries, and rate limits isolated.

### Backend Dispatch Logic (Bun/Hono)

```js
const results = await Promise.allSettled(
  post.platforms.map(platform =>
    dispatchToN8n(platform, buildPayloadFor(platform, post)) // decrypts + injects that platform's token only
  )
);
// results are then written to PostLogs and aggregated into the Post's overall status (see Section 6)
```

Rate limiting happens **here**, before dispatch — a token-bucket limiter per `(user, platform)` pair, sized to each platform's documented API quota (Graph API, YouTube Data API v3 units, etc.). A call that would exceed quota is queued/delayed by the backend rather than sent to n8n.

**Two distinct failure modes, confirmed by real testing (Sep 2026) — must be handled differently:**

1. **Measured quota throttling** — Graph API returns an `X-App-Usage` / `X-Page-Usage` header on *every* response with `call_count` / `total_time` / `total_cputime` percentages. Each n8n callback (Section 6) should pass these through so the backend's token bucket can throttle proactively as a Page approaches ~80-90% usage, instead of only reacting after a 400. This is what the token-bucket limiter above was designed for.
2. **Abuse/spam block (Meta error code `368`, e.g. subcode `1390008`)** — not a quota counter at all; it's Meta's trust-score heuristic reacting to a suspicious pattern (rapid repeat posts, identical content, unverified/dev-mode app). Retrying — even with backoff — does not reliably help and may prolong the block, which can last minutes to ~24h. The backend must treat this as a **circuit breaker**, not a queue-and-retry case: on `code: 368` / `type: OAuthException`, immediately pause further dispatch for that `(user, platform)` for a cooldown window and surface it in the Error Center as an actionable alert, rather than silently re-attempting.
3. **YouTube's upload-audit gate (pre-launch blocker, not a runtime case)** — confirmed by real testing (Sep 2026) that a `quotaExceeded` 429 on YouTube's resumable-upload init call can fire even while Cloud Console's own `Video Uploads per day` metric shows 0% usage. Google enforces a **separate, undocumented ceiling on the video-upload feature** for any project that hasn't completed their **Audit and Quota Extension** review — it doesn't appear anywhere in the standard quota dashboard, isn't adjustable by requesting a higher number there, and is **project-wide** (shared across every user of the SaaS), not per-user like everything else in this section. Unlike cases 1-2, there's no backend logic that works around this — it's a hard external dependency that must be resolved (audit request filed and approved, realistic lead time days-to-weeks) **before** the YouTube integration can support more than a handful of test uploads total, regardless of how many users the product has.
4. **Pinterest's Developer App review (pre-launch blocker, same shape as case 3)** — submitting the app (Sep 2026) required a live company/app URL and privacy policy link before Pinterest would even accept the form, then places the app in manual review ("your request is still being reviewed") with no in-dashboard status/ETA — confirmation only arrives by email. New apps default to **Trial access** (limited scopes/rate limits) regardless of outcome; reaching **Standard Access** for production traffic needs a separate review after that. Same implication as the YouTube gate: this is an external dependency with unknown lead time, not something the backend can work around, and it blocks `pinterest-poster` beyond a handful of test posts until it clears.

> **Note (Sep 16, 2026):** the schema below is the aspirational full design. The first real implementation (`backend/src/service/n8n.ts` dispatching to `facebook-poster.json`, confirmed working end-to-end) is deliberately simpler — no `youtube_metadata` block (Facebook-only so far) and `token` is shaped `{ page_id, access_token }` rather than the IG example below. A `callback_url` field (pointing at `${PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`) is also sent per-call rather than assumed, since it's what each workflow's callback node actually reads. This will converge back toward the full schema as more platforms get wired up.
>
> **Note (Sep 17, 2026):** Instagram is now the second platform actually wired to the backend (`buildInstagramPayload`/`dispatchInstagramToN8n` in `service/n8n.ts` → `instagram-poster.json`). Its real `token` shape is `{ ig_business_id, access_token, graph_host }` — `graph_host` is the one addition beyond what §2.2 alone would suggest: since an Instagram token's validity depends on *which OAuth product connected it* (`graph.facebook.com` for Facebook Login, `graph.instagram.com` for standalone Instagram Login — see §2.2), the backend resolves that once via `GRAPH_HOST[connectedAccount.connectionMethod]` and ships the result as plain data in the payload. `instagram-poster.json`'s HTTP nodes build every URL as `graph_host + '/v23.0/' + ig_user_id + '/...'` — n8n never decides the host itself, it only ever echoes back what the backend told it. `media_type` for Instagram is sent as the raw Prisma enum value (`IMAGE`/`CAROUSEL`/`REELS`/`STORIES`) — no `PHOTO`/`MULTI_PHOTO` renaming like Facebook's, since `instagram-poster.json`'s Switch node was built to match those values verbatim.
>
> **Note (Sep 21, 2026):** Threads is now the third platform wired to the backend (`buildThreadsPayload`/`dispatchThreadsToN8n` in `service/n8n.ts` → `threads-poster.json`). Its `token` shape is the simplest of the three — just `{ access_token }`, no id/host field at all, since every Threads call target is the caller's own `/me/threads` (§2.3). `media_type` is sent as the raw Prisma enum value (`TEXT`/`IMAGE`/`VIDEO`), matching `threads-poster.json`'s Switch node verbatim, same convention as Instagram's. Only `TEXT`/`IMAGE`/`VIDEO` are accepted for Threads — `CAROUSEL`/`REELS`/`STORIES` are rejected by `posts.ts`'s `SUPPORTED_MEDIA_TYPES` before ever reaching n8n.

### Webhook Payload Schema (Sent from Backend to n8n) — one call per platform

```json
{
  "post_id": "pst_883920",
  "user_id": "usr_4492",
  "platform": "instagram",
  "content": "Check out our latest product launch! 🚀",
  "media_type": "VIDEO",
  "media_urls": ["https://s3.amazonaws.com/my-bucket/videos/vid_001.mp4"],
  "youtube_metadata": {
    "title": "Product Launch 2026 #Shorts",
    "description": "Full details on our site!",
    "privacy": "public"
  },
  "token": {
    "ig_business_id": "17841400987654321",
    "access_token": "EAAX..."
  }
}
```

> Only the `token` block relevant to `platform` is ever included — credentials are passed per-call and never stored inside n8n itself.

### Per-Platform n8n Workflow (same shape as before, just no longer branched together)
* **`facebook-poster`**: `HTTP Request` node (`/feed`, `/photos`, `/videos`, or the split-upload+`/feed` flow for `MULTI_PHOTO`) — not the typed `Facebook Graph API` node, since its `Credential` field can't take a per-call dynamic token; access token is passed as a query param from the webhook payload instead. Testing status (Sep 2026): `TEXT`, `PHOTO`, `VIDEO`, and `MULTI_PHOTO` (carousel) all confirmed working end-to-end after token rotation — carousel's multi-upload-then-attach flow was re-verified once the earlier rate limit cleared and posts correctly.
* **`instagram-poster`**: 2-Step Flow — `POST {graph_host}/{ig_business_id}/media` (create container) ➔ **Wait Node** (5-10s) ➔ `POST {graph_host}/{ig_business_id}/media_publish`. Every URL is built from `graph_host` in the webhook payload (see §5 Sep 17 note above), not a hardcoded host — the same workflow serves both Facebook-Login-connected and Instagram-Login-connected accounts. Callback nodes send the `x-callback-secret` header (added Sep 17, matching `facebook-poster`'s pattern from Session 18).
* **`threads-poster`**: 2-Step Flow — `POST https://graph.threads.net/v1.0/me/threads` (create container) ➔ **Wait Node** (5s text / 10s image / 10s carousel / 60s video) ➔ `POST .../me/threads_publish`. Wired to the backend Sep 21, 2026 (§2.3); callback nodes gained the `x-callback-secret` header the same day, matching `facebook-poster`/`instagram-poster`. **`CAROUSEL` added Sep 23, 2026**: same split-item-containers → aggregate → parent-container pattern as `instagram-poster`'s carousel (child containers created with `is_carousel_item=true`, combined via `media_type=CAROUSEL&children=id1,id2,...`) — image-only for now, matching the Facebook/Instagram carousel scope in this codebase, even though Threads' own API also accepts video children. Known limitation carried over from the workflow's own sticky note, and **confirmed still unfixed as of Sep 23**: publish uses a blind time-based Wait rather than polling the container's `status` field until `FINISHED` — see the new "Known Gap" callout in §6 for why this is a real (not just theoretical) failure mode and the planned fix.
* **`youtube-poster`**: `Download Video` (plain HTTP GET on `media_urls[0]`, S3 in production) ∥ `Initiate Resumable Upload` ➔ `Merge` ➔ `Upload Video Binary` (PUT to the session `Location`) ➔ callback. **Wired to the backend Sep 23, 2026** (§2.4): payload is `{ media_type, media_urls, youtube_metadata: { title, description, privacy, made_for_kids, tags, category_id }, token: { access_token } }` — the backend always hands n8n an already-fresh access token, refresh token/client secret never leave the backend. Callback nodes gained the `x-callback-secret` header, matching the other workflows. `media_type` is `VIDEO` or `SHORTS`; YouTube has no API flag for Shorts (it classifies vertical/square ≤3 min videos itself), so `SHORTS` only makes the backend append `#Shorts` to the description if absent. The callback's `SUCCESS` means *upload accepted*, not published — see §6's poller. Still carries the §3 download-then-upload bottleneck.
* **`pinterest-poster`** *(planned, blocked on Developer App review — see §5 case 4)*: `HTTP Request` node(s) against Pinterest API v5 — `GET /v5/boards` to resolve `board_id`, then `POST /v5/pins` with `media_source` + `board_id`, same per-call dynamic-token pattern as the other HTTP-Request-based workflows.

Each workflow ends with a single **Callback HTTP Request node** POSTing its own result back to `/api/webhooks/n8n-callback` — it does not know about, or wait for, the other platforms' workflows.

### Queue Mode & Kubernetes Scaling

- n8n runs in **queue mode**: `n8n-main` (webhook receiver, pushes `{workflowId, payload}` to Redis) + `n8n-worker` replicas (pull jobs from Redis, read the workflow definition from the shared Postgres store, execute it). Main and worker are stateless copies of the same n8n app — neither "owns" a workflow.
- Deploy both roles on **Kubernetes**; use **KEDA** to autoscale `n8n-worker` replica count based on Redis queue depth, so throughput grows with load instead of being capped by a single sequential worker.
- Workers share **S3** for any binary data a workflow touches (e.g. the YouTube video download) since local worker disk isn't shared across replicas.
- Scaling n8n/K8s raises *throughput headroom*, not the actual ceiling — platform API rate limits are the real constraint, which is why limiting happens in the backend before a job ever reaches Redis.

> **Note (Sep 30, 2026):** K8s + KEDA remains the end state but is deferred at launch. See `deploymentPlan.md`: single EC2 box + docker compose first, n8n regular → queue mode on the same box, and explicit triggers (§6 there) for moving to Kubernetes.

---

## 6. Notification & Reporting System

### Return Webhook Response Schema (Sent from each per-platform n8n workflow to Backend)

Since each platform now runs as its own workflow triggered by its own webhook call, each one calls back independently with **its own result only** — there is no bundled `results` array from n8n anymore.

> **Note (Sep 16, 2026):** the real `POST /api/webhooks/n8n-callback` route (and what `facebook-poster.json`'s callback nodes actually send) implements a simpler subset of this — `{ post_id, platform, status, platform_post_id, error }` only, no `error_type`/`usage` fields yet, and auth is a plain `x-callback-secret` shared-secret header rather than anything richer. `error_type`/`usage`-driven handling (circuit breaker for `ABUSE_BLOCK`, proactive throttling from `usage`) is still aspirational — confirmed working today is just the `SUCCESS`/`FAILED` → `Post.status` update.

```json
{
  "post_id": "pst_883920",
  "platform": "instagram",
  "status": "SUCCESS", // SUCCESS | FAILED
  "platform_post_id": "179001122334455",
  "error": null,
  "error_type": null, // null | RATE_LIMIT | ABUSE_BLOCK | AUTH_ERROR | OTHER — drives which failure-mode handling in §5 applies
  "usage": { "call_count": 12, "total_time": 4, "total_cputime": 3 } // parsed from Graph API's X-App-Usage/X-Page-Usage header, if present; null for platforms without an equivalent header
}
```

`error_type: ABUSE_BLOCK` (Meta code `368`) triggers the circuit breaker described in §5, not the retry/backoff path — the Error Center (below) should present it as "Meta temporarily blocked this account for suspicious activity" rather than a generic failure.

### Async Media Processing Poller (Video)

Confirmed by testing (Sep 2026): a `SUCCESS` callback for `media_type: VIDEO` on Facebook only means `POST /{page_id}/videos` **accepted** the upload — Graph API hands back a video `id` immediately, but the video is transcoded asynchronously and does not appear on the Page (Feed or Video Library) until processing finishes, sometimes several minutes later. The n8n callback's `platform_post_id` cannot be treated as "now live" for video the way it can for TEXT/PHOTO.

- On a `VIDEO` `SUCCESS` callback, the backend enqueues a **status poller** job (BullMQ repeatable job — not another n8n workflow) keyed on `platform_post_id` + the account's token.
- Poller calls `GET /{video_id}?fields=status` every **30 seconds**.
- `status.video_status`:
  - `"processing"` → reschedule for another 30s.
  - `"ready"` → mark the `PostLogs` row finalized/confirmed, fire the completion notification (Web Push + in-app pop-up — see Dual Notification Engine below).
  - `"error"` → mark `FAILED` with `error_type: PROCESSING_FAILED`, surface in the Error Center like any other failure.
- Hard timeout after ~15 minutes (30 polls): if still unresolved, mark `UNKNOWN` rather than polling forever, and flag for manual check.
- Only confirmed necessary for Facebook video so far; worth verifying whether Threads/Instagram video containers need the same treatment once those are load-tested with larger files.
- **Implementation (as built):** one shared BullMQ queue/worker (`queue/video-status-queue.ts` / `video-status-worker.ts`) for every platform that needs it — Facebook, LinkedIn (Sep 22), **YouTube (Sep 23)**. Enqueued only from `routes/webhooks.ts` on a `SUCCESS` callback; the job carries `{ postId, platform, platformPostId, mediaId }` through Redis (`mediaId` = what's polled, `platformPostId` = what's logged — differ only for LinkedIn). The worker's per-platform `PLATFORMS` table maps each platform to its status check, and `POLL_POLICY` (a `Record<VideoPollPlatform, …>`, so a new platform can't compile without an entry) gives each its own attempt count and delay function, applied through a custom BullMQ `backoffStrategy`. Facebook/LinkedIn keep the fixed 30s × 30 (~15 min) above; **YouTube uses capped exponential backoff** — 15s, 30s, 1m, 2m, 4m, then 5m × 5 (11 checks, ~33 min) — since most videos finish in the first minutes and each check costs a YouTube quota unit. YouTube is polled for *every* post (all its posts are video) via `videos.list?part=status`: `uploadStatus` `processed` → `PUBLISHED`; `failed`/`rejected`/`deleted` → `FAILED` with YouTube's `failureReason`/`rejectionReason` (duplicate, copyright, etc.). Failure logs now also record `platformPostId` so the video can be found manually.
- **Why one queue, not per-platform (decided Sep 23):** each job is a single fast status call that throws to reschedule rather than blocking, so with concurrency 5 one platform's burst can't starve another's. Split per platform only once one needs its own rate limiter (BullMQ's limiter is per-queue) or independent scaling.
- **When the status check throws (fixed Oct 2, 2026):** a network error, revoked token or quota error used to be retried until the job ran out of attempts and was then deleted (`removeOnFail`) without writing anything, so the post sat in `PROCESSING` until the 90-minute callback deadline failed it with the misleading "No result came back". Now `pollVideoStatus` fails the target itself on the last attempt, with the real error and `platformPostId` ("Couldn't confirm {platform} finished processing the video — it may still be live there. …"). An expired or revoked token (`isAccountAccessError` in `lib/platform-error.ts`, the same patterns as its "reconnect" display rules) fails it on the first check, since every retry would fail the same way. A `worker.on("failed")` backstop fails the target after the last attempt for anything thrown outside the check (a database error, say).
- **Lost jobs (fixed Oct 2, 2026):** Redis runs without AOF, so a restart can lose a target's publish or callback-deadline job and leave it `PROCESSING` for good. `posts.dispatched_at` (migration `20261002070000_add_post_dispatched_at`) is stamped right *before* the hand-off to n8n and cleared by a retry. Every 5 minutes, next to the schedule reconciler, `reconcileInFlight` (`queue/publish-worker.ts`) checks every `PROCESSING` target. A target never handed to n8n with no pending publish job is queued again. A target that was handed off and is past its callback deadline plus 5 minutes' grace is failed with the deadline job's own message. Stamping before the call means a crash mid-call ends in "No result came back", never a second post. The migration backfills rows already `PROCESSING` as sent, for the same reason.

### Known Gap: Container-Status Polling Before Publish (Instagram Reels / Threads Video) — documented Sep 23, 2026, not yet built

This is a **different** gap from the Async Media Processing Poller above — that poller runs *after* a Facebook/LinkedIn video publish succeeds, confirming the already-live post finished transcoding. This gap is about *before* publish: `instagram-poster.json` (Reels) and `threads-poster.json` (Video) both create a media container, then blind-`Wait` a fixed duration (60s for both), then call `media_publish`/`threads_publish` regardless of whether Meta's server-side processing actually finished.

**Why this is a real failure mode, not just a theoretical one:**
- Threads video allows up to **1 GB / 5 minutes** (§4 Rule Validation Matrix); Instagram Reels has a comparable ceiling. A file near that size, or a slow/throttled source URL fetch on Meta's end, can easily leave the container still `IN_PROGRESS` after 60 seconds.
- Unlike the post-publish poller's failure mode (which just delays the "confirmed live" notification), this one **fails the publish call outright** — `threads_publish`/`media_publish` returns an error (Meta's own docs describe a "media not ready"-type response) if called before the container reaches `FINISHED`. There's no retry-and-recover; the post fails and the user has to resubmit.
- The 60s figure was chosen empirically during standalone workflow testing (`history.md` Session 8/13) for typical small test clips — it was never derived from Meta's worst-case processing time, and Meta's own API docs recommend polling instead of a fixed wait specifically because processing time isn't guaranteed to fit any fixed window.

**Planned fix (not implemented yet):** replace the fixed `Wait` node in both `instagram-poster.json` and `threads-poster.json` with an actual poll loop between container creation and publish:
1. `GET /{container_id}?fields=status,error_message` (Threads: `graph.threads.net`; Instagram: `{graph_host}/{ig_business_id}` container).
2. If `status` is `IN_PROGRESS`, `Wait` a short interval (e.g. 5-10s) and retry — same n8n `Wait` → `HTTP Request` → `IF` loop shape as a `SplitInBatches`-based retry, built inside the workflow itself since that's where the container/publish calls live.
3. If `FINISHED`, proceed to publish. If `ERROR` or a timeout ceiling is hit (analogous to the 15-minute/30-attempt cap the backend's Facebook/LinkedIn poller already uses), fail cleanly with a real error message instead of guessing.

This only affects the two platforms whose publish flow uses a container + blind wait (Instagram Reels, Threads Video) — Facebook and LinkedIn video already have real post-publish status polling (the Async Media Processing Poller above / `video-status-queue.ts`), so they're not in scope for this fix.

### Backend-Side Aggregation

The backend, not n8n, owns turning N independent per-platform callbacks (or `Promise.allSettled` results if it dispatched them together) into the overall post status:

- Write one `PostLogs` row per callback received.
- Once all dispatched platforms for a `post_id` have reported back (or timed out), compute `Posts.status`:
  - all `SUCCESS` → `PUBLISHED`
  - all `FAILED` → `FAILED`
  - mixed → `PARTIAL_FAILURE`
- This replaces the old n8n-side "Aggregate Results" code node from the single-workflow design — aggregation now lives entirely in the backend since the platforms never share an n8n execution to aggregate within.

### Dual Notification Engine
* **In-App Realtime Updates**: Web App receives WebSocket / Server-Sent Events (SSE) from backend to update status pills (`Published` 🟢, `Partial Failure` 🟡, `Failed` 🔴) instantly without page refresh.
  > **Note (Sep 16, 2026):** deliberately deferred — `history.tsx` currently polls `GET /api/posts` every 5s, which is real but minor waste (no-op requests when nothing changed). Discussed replacing it with `socket.io`/SSE push now vs. later; decided to hold off until all V1 platforms are integrated and dispatching (end of Phase 3), so the live-update layer is built once against the final multi-platform `Post`/`PostLog` shape rather than being reworked per platform as each one comes online. This is unrelated to and does not replace the Facebook video-status poller (§6 below) — that poller exists because Facebook itself has no push/webhook for VOD transcoding completion (only a `live_videos` webhook for going *live*), so backend→Facebook must stay pull-based regardless; only the backend→frontend leg is the deferred-but-planned WebSocket candidate.
* **Push Notifications / Pop-up**: For completions that resolve later than the initial callback — currently just the Video Processing Poller above — the backend fires a Web Push notification (and an in-app pop-up if the tab is open) once polling confirms `"ready"` or `"error"`, since the user may have navigated away during the multi-minute transcode wait.
* **Email Alerts (Resend / SendGrid)**: On completion (or if errors occurred), the backend dispatches an HTML email report summarizing the published posts and highlighting any failed platforms with direct resolution links.

### Error Center & Retry Mechanism
* Users can view exact, human-readable diagnostics in the **Error Center** (e.g. *"Threads token expired"*, *"Video aspect ratio invalid"*).
* A single-click **"Retry Failed Platforms"** button re-enqueues only the failed platforms without re-posting to successfully published networks.

---

## 7. Database Schema Design

### Core Tables (PostgreSQL, via Prisma)

> **Planned Sep 24, 2026 (§9):** `ConnectedAccounts` and `Posts` move from `user_id` to `workspace_id` ownership, `Users` gains `google_sub`/`avatar_url`/`last_login_at`, and new `Workspaces`/`Memberships`/`WorkspaceInvites` tables are added. The tables below still describe the current single-user schema until that migration lands.

#### `Users` Table
* `id` (UUID, Primary Key)
* `email` (String, Unique)
* `name` (String)
* `created_at` (Timestamp)

#### `ConnectedAccounts` Table
* `id` (UUID, Primary Key)
* `user_id` (Foreign Key -> Users.id)
* `platform` (Enum: `FACEBOOK`, `INSTAGRAM`, `THREADS`, `YOUTUBE`, `PINTEREST`)
* `account_name` (String)
* `platform_account_id` (String — Page ID, IG Business ID, Channel ID, Pinterest Board ID)
* `connection_method` (Enum: `FACEBOOK_PAGE`, `INSTAGRAM_LOGIN`, `THREADS_LOGIN` — `THREADS_LOGIN` added Sep 21, 2026. Only Instagram meaningfully has *two* connection methods (§2.2); Threads' single OAuth path still gets its own enum value, `THREADS_LOGIN`, rather than defaulting to `FACEBOOK_PAGE`, purely so the column's meaning stays "which OAuth product connected this row" for every platform rather than being Instagram-specific. `LINKEDIN_LOGIN` (Sep 22) and `YOUTUBE_LOGIN` (Sep 23) followed the same convention; Pinterest still defaults to `FACEBOOK_PAGE` as a placeholder until it's implemented. **Part of the table's unique key** — `(user_id, platform, platform_account_id, connection_method)` — because Instagram's two connection methods can resolve to the same `platform_account_id` while issuing tokens valid on different Graph API hosts; without this column in the key, connecting via one method silently overwrote the other's token (real bug, fixed Sep 17 — see §2.2).
* `encrypted_access_token` (Text — AES-256-GCM encrypted; see **Token Encryption Scheme** below for the exact byte format)
* `encrypted_refresh_token` (Text, Nullable — AES-256-GCM encrypted; `NULL` for platforms with no separate refresh token, e.g. Facebook/Instagram)
* `key_version` (Integer — which encryption key encrypted this row's tokens; see **Token Encryption Scheme** below for why this exists)
* `token_expires_at` (Timestamp, Nullable — `NULL` where meaningless for that platform's refresh_strategy)
* `refresh_strategy` (Enum: `NONE`, `SLIDING_WINDOW`, `ON_DEMAND`, `REQUIRES_RECONNECT` — last one added Sep 22 for LinkedIn. `ON_DEMAND` is live for YouTube as of Sep 23; for it, `token_expires_at` is the short-lived access token's expiry and a `NULL` `encrypted_refresh_token` means "Google revoked it, reconnect needed")
* `last_refreshed_at` (Timestamp, Nullable — for debugging/auditing refresh jobs)
* `disconnected_at` (Timestamp, Nullable — added Sep 21, 2026. `NULL` means actively connected. Clicking **Disconnect** sets this instead of deleting the row, because `Posts.connected_account_id` is a `RESTRICT` foreign key — a hard delete fails outright once the account has post history. Every read path that lists/resolves an account for use (`GET /api/integrations`, post-creation account lookup, the Instagram duplicate-account check) filters `disconnected_at IS NULL`. Reconnecting via OAuth `upsert`s on the same composite unique key above and clears this field, reviving the row — and its `Posts`/`PostLogs` history — rather than creating a duplicate or erroring on the unique constraint.)

> **Refresh shapes by platform** (drives the `refresh_strategy` switch, not per-platform `if` branches scattered through the codebase):
> * **`NONE`** — Facebook / Instagram. Page token has no fixed expiry in practice; no background job acts on it, user just re-connects if it ever stops working.
> * **`SLIDING_WINDOW`** — Threads (60-day) and Pinterest (30-day access / ~1yr refresh). A scheduled job scans for rows nearing `token_expires_at` and proactively refreshes. Not one uniform call shape though: Threads renews the *same* access token in place (no `encrypted_refresh_token` involved), while Pinterest consumes `encrypted_refresh_token` to mint a brand-new access token — same schedule, different per-platform refresh-call logic inside that one job.
> * **`ON_DEMAND`** — YouTube. `encrypted_refresh_token` never expires on its own; no background job needed — backend just exchanges it for a fresh access token right before each upload call.

### Token Encryption Scheme (finalized Sep 11, 2026)

Tokens must be **reversibly encrypted, not hashed** — unlike a password, the backend needs the literal plaintext value back at dispatch time to inject into the n8n webhook payload (§5). A leak of this column is equivalent to handing an attacker write access to a user's social accounts with no password/2FA needed, so encryption at rest here is a hard requirement, not a nice-to-have.

- **Cipher/mode**: **AES-256-GCM**, via Bun's built-in `node:crypto` — no extra dependency. GCM is used specifically because it bakes in an authentication tag (tamper detection), unlike CBC which needs a separately bolted-on HMAC to get the same guarantee.
- **Nonce/IV**: GCM requires a fresh, random 12-byte nonce for every encryption call — reusing one with the same key is a critical failure (can allow tag forgery or key recovery), not just "weaker" encryption. The nonce isn't secret, so it doesn't need its own column: `encrypt()` packs `nonce || ciphertext || authTag` into one buffer, base64-encodes it, and that's the entire value stored in `encrypted_access_token` / `encrypted_refresh_token`. `decrypt()` slices the three pieces back apart by fixed byte length before calling the AES-GCM primitive.
- **Key storage (now, proportionate to current scale)**: a single master key as an environment variable (`TOKEN_ENCRYPTION_KEY_V1`, 32 random bytes, base64), injected via the hosting platform's/Docker's secrets mechanism — never committed, never logged, and never stored alongside the Postgres credentials (the whole point is that a DB-only leak — backup theft, SQL injection — doesn't also hand over the key). Not standing up Vault/KMS infrastructure before there's a paying user to justify it.
- **`key_version` column and rotation**: each row records which key encrypted it. Rotating to a new key (`KEY_V2`) doesn't require downtime or a blocking migration: add `KEY_V2` to the app's key lookup alongside `KEY_V1` (both held at once, indexed by version), flip new writes to stamp `key_version = 2`, and existing rows keep decrypting correctly via `KEY_V1` since `decrypt()` looks up `keys[row.key_version]` instead of assuming one global key. A low-priority background job then walks rows still on `key_version = 1`, decrypts with `KEY_V1`, re-encrypts with `KEY_V2`, and updates them — spread over hours/days with zero outage. Once no rows reference `key_version = 1` anymore, that key is safe to delete from the secrets store.
- **Implementation shape**: one backend utility module — `encrypt(plaintext, keyVersion) → { ciphertext, keyVersion }` and the matching `decrypt(ciphertext, keyVersion)`. Called only from two places: the OAuth callback routes (encrypt, on connect/refresh) and the dispatch layer (decrypt, immediately before injecting the token into the n8n webhook payload). Never touches the frontend, never touches n8n — consistent with §5/§7's existing rule that n8n never stores or reads credentials itself.

#### `Posts` Table
* `id` (UUID, Primary Key)
* `user_id` (Foreign Key -> Users.id)
* `caption` (Text)
* `media_type` (Enum: `TEXT`, `IMAGE`, `VIDEO`, `CAROUSEL`, `REELS`, `STORIES`, `SHORTS` — `SHORTS` added Sep 23, YouTube-only)
* `media_urls` (JSON Array of S3 URLs)
* `status` (Enum: `DRAFT`, `SCHEDULED`, `PROCESSING`, `PUBLISHED`, `PARTIAL_FAILURE`, `FAILED`)
* `scheduled_for` (Timestamp, Nullable)
* `platform_options` (JSON, Nullable — added Sep 23, 2026. Platform-specific fields the shared caption/media columns can't hold; currently only YouTube's `{ title, privacyStatus, madeForKids, categoryId, tags }`. Validated per platform by zod in `routes/posts.ts`, not by the DB. For YouTube, `caption` holds the video description.)
* `created_at` (Timestamp)

#### `PostLogs` Table
* `id` (UUID, Primary Key)
* `post_id` (Foreign Key -> Posts.id)
* `platform` (Enum)
* `status` (Enum: `SUCCESS`, `FAILED`)
* `platform_post_id` (String, Nullable)
* `error_message` (Text, Nullable)
* `executed_at` (Timestamp)

> **Note**: under the per-platform-workflow design (Section 5), one `PostLogs` row is inserted per n8n callback received — not written in a single batch from one bundled n8n response. `ConnectedAccounts.encrypted_access_token` is decrypted by the backend only at dispatch time and injected into that call's payload; n8n itself never reads from or stores into this table/vault.

---

## 8. Implementation Roadmap

### Phase 1 — SaaS Core & OAuth Infrastructure
- [x] Spike-test `ioredis`/BullMQ under Bun (see §1 "BullMQ/ioredis-under-Bun Spike Test Results" — all 7 scenarios passed, Sep 11 2026). `@prisma/adapter-pg` and Bun's native S3/Redis clients already confirmed working (Sep 10).
- [x] Set up Web App Framework: Bun + Hono backend API, Vite + React frontend.
- [x] Configure database schema (PostgreSQL, Docker-hosted) via Prisma (driver adapter) with AES-256-GCM token encryption (versioned keys, per §7 Token Encryption Scheme).
- [x] Implement OAuth 2.0 handler for Meta Facebook (Sep 16), both Instagram connection methods (Sep 17), and Threads Login (Sep 21) — Google/Pinterest callback routes still pending, per §2.
- [x] Build Integration Dashboard with "Connect / Disconnect" buttons (Facebook, both Instagram methods, Threads; duplicate-connect guard + disconnect toasts added Sep 16-17). "Disconnect" is a soft-delete (Sep 21) so accounts with post history can be disconnected/reconnected without hitting the `Posts` FK constraint.
- [ ] App authentication & workspaces (§9, planned Sep 24): (A) workspace schema + data migration, (B) Google sign-in via OIDC + PKCE with Redis sessions, (C) `requireAuth` + workspace-membership middleware replacing `getOrCreateDefaultUser()`, platform connect flows bound to session + workspace, (D) frontend login/route guard/workspace switcher, (E) invites, (F) single-origin dev setup + docs.

### Phase 2 — Media Engine & Post Composer
- [x] Set up AWS S3 bucket and presigned URL upload handler (§11, Sep 29 2026 — code done; bucket deploy + live test pending).
- [x] Pre-dispatch media dimension probe + per-platform aspect-ratio warnings and read-only preview grid in the composer (§3 "Per-Platform Media Fitting", step 1; implementation plan §12.7 step 1 — code done Sep 30 2026, see §12.10; live upload test pending).
- [x] Ratio-locked cropper with safe-zone overlays; store per-target crop settings against a single master upload (§3, step 2; §12.7 step 2 — code done Sep 30 2026, see §12.11; composer not yet tried in a browser).
- [x] `sharp`/`ffmpeg` render worker on its own BullMQ queue (crop or blurred-background pad, images and video in one release), dispatching rendered-version S3 URLs to n8n (§3, step 3; §12.7 step 2 — renders verified against S3 Sep 30 2026, see §12.11; no live post yet).
- [ ] Smart-crop defaults, video auto-reframing, optional generative outpainting (§3, step 4 — later; §12.7 step 3).
- [ ] Build Post Composer UI with real-time platform validation rules.

### Phase 3 — n8n Webhook & Execution Workflow
- [x] Build one independent n8n workflow per platform (`facebook-poster`, `instagram-poster`, `threads-poster`, `youtube-poster`) — no shared "master" workflow with internal platform branching. (`pinterest-poster` still pending Developer App review.)
- [x] Configure platform nodes with dynamic expressions for tokens and IDs, sourced from the per-call webhook payload only — confirmed for `facebook-poster`, `instagram-poster` (Sep 17, including per-call `graph_host` selection, per §2.2/§5), and `threads-poster` (Sep 21, simplest `token` shape of the three — just `access_token`, per §5).
- [x] Implement S3 binary download for YouTube node — replaced by the chunked resumable relay from S3 (§15, Oct 1). Tested live through the app Oct 1, including a large video and Wi-Fi turned off mid-upload.
- [x] Wire YouTube to the backend (Sep 23) — Google OAuth connect (§2.4), `ON_DEMAND` token refresh, `buildYouTubePayload`/`dispatchYouTubeToN8n`, `youtube-poster.json` callback secret + new metadata fields, YouTube added to the shared video-status poller with exponential backoff (§6), composer title/visibility/category/made-for-kids/tags fields. Confirmed with live end-to-end posts through the app (Oct 1).
- [x] Log a `FAILED` `PostLog` when a video-status poll job exhausts its attempts by *throwing* (network error/revoked token) — fixed Oct 2: fails on the last attempt with the real reason, or at once for a revoked token, plus a `failed`-event backstop (§6).
- [x] Reconciler for `PROCESSING` targets, so a Redis restart can't leave a post stuck (§6) — built Oct 2: `posts.dispatched_at` plus `reconcileInFlight`, which queues never-sent targets again and fails sent ones past their callback deadline.
- [x] Apply the streaming-relay fix (§3, video-only) to `linkedin-poster.json` and `youtube-poster.json` — built Oct 1 as a chunked relay (§15.10), tested live through the app on LinkedIn and YouTube Oct 1; `linkedin-poster.json` itself (text/image/video, standalone-tested Sep 22) is wired to the backend dispatcher and posts through the app (text, image, carousel and video confirmed Oct 1).
- [ ] Stand up n8n in **queue mode**: Postgres for shared workflow storage, Redis for the job queue, `n8n-main` + `n8n-worker` roles. (Current dev setup, Sep 16, is a single non-queue-mode n8n container in `backend/docker-compose.yml` — fine for one platform/low volume, not yet the queue-mode architecture this section describes.)
- [ ] Deploy n8n main/worker on Kubernetes; configure **KEDA** autoscaling of worker replicas on Redis queue depth. *(Deferred until the triggers in `deploymentPlan.md` §6; launch runs compose on one EC2 instance.)*
- [ ] Build the backend **fan-out dispatcher** (`Promise.allSettled` over selected platforms) and **per-`(user, platform)` rate limiter** (token bucket sized to each platform's quota) — current dispatch (Sep 16) is a single synchronous call to one platform (Facebook), not the multi-platform fan-out this describes. **Planned in detail in §10 (Sep 29)** — fan-out is now per-target BullMQ `publish` jobs rather than an in-request `Promise.allSettled`, so scheduling shares the same path. The rate limiter itself is **planned in §13 (Sep 30)**: per platform account slots in Postgres, pacing, duplicate guard and a circuit breaker.
- [x] Build Return Webhook Callback handler on backend (Sep 16) — implements per-callback `PostLogs` insert + direct `Posts.status` update for the single-platform case; cross-callback aggregation across multiple platforms (Section 6) still pending, since nothing dispatches to more than one platform yet.
- [x] Add `CAROUSEL` support to `threads-poster.json` (Sep 23) — same split/aggregate pattern as `instagram-poster`'s carousel, image-only.
- [ ] Replace the fixed-`Wait`-then-publish pattern in `instagram-poster.json` (Reels) and `threads-poster.json` (Video) with real container-status polling before calling `media_publish`/`threads_publish` — documented as a known gap in §6 ("Known Gap: Container-Status Polling Before Publish", added Sep 23); not yet built.

### Phase 4 — History, Error Center & Notifications
- [ ] Build History Dashboard & Error Center UI.
- [ ] Implement WebSockets/SSE for live dashboard updates — deliberately deferred (see §6 note, Sep 16) until all V1 platforms are integrated; `history.tsx`'s 5s `GET /api/posts` poll is the interim placeholder.
- [ ] Set up Email Notification service (Resend / SendGrid).
- [ ] Implement "One-Click Retry" for failed post attempts.

---

## 9. App Authentication, Sessions & Workspaces

> **Status (Sep 24, 2026):** Phase A (workspace schema, migration `20260924060000_add_workspaces_and_login`) applied. Phase B (Google sign-in, Redis sessions, `/api/me`, `/api/logout[-all]`, Vite `/api` proxy) live-tested. Phase C done: data routes moved under `/api/workspaces/:workspaceId/*` behind `requireAuth` + `requireWorkspace` (non-members get 404); connect flows take `?workspaceId=`, check session + membership at start, and at the callback the state must belong to the same signed-in user (`lib/connect-state.ts`); PKCE added to YouTube connect (Meta/LinkedIn unchanged); `csrf()` on `/api/*`; per-IP rate limit on `/api/login/*`; `/docs` + `/openapi.json` dev-only; single-user mode (`DEFAULT_USER_*`, `getDefaultWorkspaceContext`) removed. Phase D (workspace URLs, switcher, avatar/logout) built Sep 24. Phase E (roles, members, invites, soft delete — backend and frontend) built Sep 29, see §9.7; Phase F not started. Rules follow the [OWASP OAuth 2.0 Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html).

This is **app login** ("who is using smPosting"), which is a different thing from the §2 **platform connect** flows ("which Facebook Page may smPosting post to"). They share nothing except the OAuth mechanics.

### 9.1 Decisions (Sep 24, 2026)

| Decision | Choice | Why |
|---|---|---|
| Login methods | **Sign in with Google only** (OpenID Connect) | No password storage, reset flows or MFA to build. Other methods may come later. |
| Who can sign up | **Anyone** | Open SaaS. |
| Google project | **Separate Google Cloud project** from the YouTube one | Login only needs `openid email profile` (non-sensitive), so this project can be published to Production without Google verification. The YouTube project stays in Testing (100 test users, 7-day refresh tokens) without blocking signups. |
| Session type | **Opaque session token in a cookie, session stored in Redis** — not stateless JWTs | Logout, "log out everywhere", account deletion and removing someone from a workspace must take effect immediately. JWTs can't be revoked without a denylist, which is a per-request lookup anyway. A Redis `GET` is sub-millisecond, and every route already queries Postgres, so the lookup is negligible. JWTs pay off when many services verify tokens without a shared store; we have one backend. |
| Session lifetime | **7 days sliding** (reset on activity), **30-day absolute cap** | |
| Tenancy | **Workspaces** — connected accounts and posts belong to a workspace, users access it through membership | Agencies: one employee manages several clients. Individuals get an auto-created "Personal" workspace and never see the concept (switcher hidden when there's only one). Doing this before real users exist is one migration; retrofitting later touches every query and unique key under live data. |
| Authorization | Tenant isolation on every request ("is this user a member of this workspace?") plus **three roles: OWNER, ADMIN, MEMBER** (revised Sep 29 — originally "no roles in V1"). Full matrix in §9.7. | An agency needs its founder to control who's in a client workspace, and a junior shouldn't be able to disconnect the client's Page. |
| Invites | **In V1, owner only.** The owner enters an email + role → if that email already has an account they're added at once, otherwise a pending invite (7 days) is accepted automatically when they sign in with Google using that (verified) email. No invite email — the owner shares the app link. | |
| Seeded user | `DEFAULT_USER_EMAIL` is the owner's own Google account → linked on first login, keeping all existing connected accounts and history. | |

### 9.2 Single-origin dev setup (solves the one-ngrok-domain limit)

Login cookies are set for one origin. Today the frontend is `localhost:5173`, the API is `localhost:4000`, and OAuth callbacks arrive on the ngrok domain (`PUBLIC_BACKEND_URL`). A cookie set on `localhost` never reaches the callback, so a connect callback couldn't know which user or workspace started it. Putting the user id in `state` is not safe (OWASP: `state` must be bound to the user agent, otherwise an attacker can attach their Page to a victim's account, or the reverse). `SameSite=None` cookies across origins weaken CSRF protection.

Fix: the same single free ngrok domain, pointed at Vite instead of the backend.

```
Before:  https://<ngrok-domain> ──► :4000 backend
After:   https://<ngrok-domain> ──► :5173 Vite ──(proxy /api/*)──► :4000 backend
```

- Callback URLs stay `https://<ngrok-domain>/api/auth/{platform}/callback`, so **no redirect URI changes** in the Meta/LinkedIn/Google dashboards. Only the new login redirect URI `https://<ngrok-domain>/api/login/google/callback` is registered, in the new Google project.
- `FRONTEND_URL` becomes the ngrok domain too. The app is opened at the ngrok URL in dev (HTTPS, which the `Secure` cookie needs).
- Vite needs `server.proxy['/api']` (with `xfwd` so the backend sees the client IP) and `server.allowedHosts` including the ngrok host.
- n8n keeps calling `localhost:4000` directly for callbacks (no browser, no cookies).
- Production: a reverse proxy / ingress does the same job as Vite (one origin, `/api` → backend).

### 9.3 Schema (Phase A)

```
User ──< Membership >── Workspace ──< ConnectedAccount
  │                        │     └──< Post (workspace_id + created_by_user_id)
  └── invited_by ──< WorkspaceInvite >──┘
```

- **`users`**: add `google_sub` (unique, nullable until first login — only the seeded user is ever null), `avatar_url`, `last_login_at`. Users are matched by Google `sub`, not email (emails can change or be reassigned).
- **`workspaces`**: `id`, `name`, `owner_user_id`, `created_at`.
- **`memberships`**: `user_id`, `workspace_id`, `created_at`, unique `(user_id, workspace_id)`.
- **`workspace_invites`**: `id`, `workspace_id`, `email` (lowercased), `invited_by_user_id`, `created_at`, `expires_at` (7 days), `accepted_at`. Unique `(workspace_id, email)` — re-inviting refreshes the same row.
- **`connected_accounts`**: `user_id` → `workspace_id`. Unique key becomes `(workspace_id, platform, platform_account_id, connection_method)`.
- **`posts`**: `user_id` → `workspace_id`, plus `created_by_user_id` (which member posted). The n8n payload's `user_id` stays and carries `created_by_user_id`; the workflows only pass it through, so they need no changes.
- **Data migration**: create a "Personal" workspace for the seeded user, add them as owner/member, move every existing row into it.
- **Sessions are not a table** — Redis keys `session:<sha256(token)>` → `{userId, createdAt}` with a 7-day TTL refreshed on use, plus a per-user set `user-sessions:<userId>` for "log out everywhere". Only the hash is stored, so a Redis dump doesn't leak usable sessions.

### 9.4 Google sign-in flow (Phase B)

Authorization Code flow + **PKCE (S256)** + **`nonce`**, confidential client (client secret sent at token exchange). Never the implicit grant, never Google One Tap / a JS SDK, so no token ever passes through browser JavaScript.

**`GET /api/login/google?next=/composer`**
1. Generate `state`, `nonce` and a PKCE `code_verifier` (32 random bytes each). Store `{codeVerifier, nonce, next}` in Redis at `oauth:state:login:<state>`, 5-minute TTL.
2. Set a short-lived `HttpOnly; Secure; SameSite=Lax` cookie containing `state` — binds the flow to this browser (OWASP §Essential Basics #2).
3. Redirect to Google with `response_type=code`, `scope=openid email profile`, `code_challenge`, `code_challenge_method=S256`, `nonce`, `state`, `prompt=select_account`.

**`GET /api/login/google/callback`**
1. Require the query `state` to equal the cookie's `state`; read the Redis entry and delete it immediately (single use).
2. Exchange the code at `https://oauth2.googleapis.com/token`, sending `code_verifier` and the client secret.
3. Verify the `id_token` with `jose` against Google's JWKS: signature, `iss` ∈ {`https://accounts.google.com`, `accounts.google.com`}, `aud == LOGIN_GOOGLE_CLIENT_ID`, `exp`, `nonce` match, `email_verified === true`.
4. Find the user by `sub`. If none, and a user with that email exists with `google_sub = NULL` (the seeded user only), link it. Otherwise create the user + a "Personal" workspace + owner membership.
5. Accept any unexpired pending invites for that email (create memberships, stamp `accepted_at`).
6. Rotate the session (delete the old one if a cookie came in — prevents session fixation), create a new one, set `__Host-sid=<token>; HttpOnly; Secure; SameSite=Lax; Path=/`. `Lax` (not `Strict`) so the cookie still comes along when Meta/Google/LinkedIn redirect the browser back to the connect callbacks.
7. Discard Google's access/refresh tokens — login doesn't need them.
8. Redirect to `next` only if it's a relative path starting with `/` and not `//` or `/\` — no open redirect (OWASP #1). Otherwise `/`.

**Other endpoints**: `POST /api/logout` (delete session + clear cookie), `POST /api/logout-all`, `GET /api/me` (user + their workspaces). Any failure redirects to `/login?error=<code>` and never echoes provider error text.

### 9.5 Authorization (Phase C)

- **`requireAuth`** middleware: hash the cookie, look up the session in Redis, refresh its TTL (respecting the 30-day cap), `c.set("user", …)`. Applied to all `/api/*` except `/api/login/*`, `/api/webhooks/*` (already guarded by `N8N_CALLBACK_SECRET`) and `/health`. `/docs` + `/openapi.json` disabled in production.
- **`requireWorkspace`** middleware: data routes move under `/api/workspaces/:workspaceId/…` (`integrations`, `posts`); checks a `Membership` exists, else **404** (not 403 — doesn't reveal the workspace exists). Every query filters by the verified `workspaceId`, same as today's `userId` filters.
- **Platform connect flows** (`/api/auth/{platform}?workspaceId=…`): require a session and membership at the start; store `{userId, workspaceId, codeVerifier?}` alongside `state`; at the callback require the session's user equals the stored user before writing the `ConnectedAccount`. Add PKCE to the Google/YouTube connect flow (and to Meta/LinkedIn where they support it).
- **CSRF**: `SameSite=Lax` + Hono's `csrf()` (Origin check) on every state-changing method + CORS locked to `FRONTEND_URL`.
- **Rate limiting**: per-IP Redis counter on `/api/login/*`.
- **Logging**: never log `code`, `state`, `id_token`, or cookies.
- **Cleanup**: remove `getOrCreateDefaultUser()` and `DEFAULT_USER_EMAIL`/`DEFAULT_USER_NAME`.
- **Tests**: user B gets 404 on user A's workspace, integrations, `connectedAccountId` in a post, disconnect and history; a connect callback with a mismatched session is rejected.

### 9.6 Frontend (Phase D)

- `useMe()` (`useQuery(["me"])`) and a `<RequireAuth>` wrapper around `AppLayout` → `/login?next=…` on 401.
- Login button = full-page navigation to `/api/login/google` (no popup, no SDK).
- `openapi-fetch` middleware: any 401 → `/login`.
- Routes move under `/w/:workspaceId/…`; the workspace switcher sits in the sidebar, hidden with one workspace; avatar + logout at the bottom.
- `API_URL` becomes relative (same origin via the Vite proxy).
- **Remember**: `composer.tsx` keeps its own platform allowlist — the workspace refactor must not drop anything from it.

### 9.7 Roles, members & invites (Phase E)

> **Status (Sep 29, 2026):** backend built (migration `20260929060000_add_workspace_roles_and_soft_delete`), OpenAPI doc + `api-schema.d.ts` regenerated, 15 end-to-end permission tests passing. Frontend built the same day (typecheck + production build clean; not yet click-tested with two real Google accounts).

**Decisions (Sep 29, 2026):**
- Exactly **one owner** per workspace (`workspaces.owner_user_id`, the creator). Ownership can't be transferred and the owner can't leave.
- **Roles** are `ADMIN | MEMBER` on `memberships.role`. OWNER is *not* a role value — it's derived from `owner_user_id`, so ownership has one source of truth.
- Every user's auto-created **Personal** workspace (`workspaces.is_personal`, at most one per user via a partial unique index) is **single-user**: no invites, can't be deleted (rename is fine). To collaborate, create another workspace.
- Deleting a workspace is a **soft delete** (`workspaces.deleted_at`). The membership check (`getRole()` in `db/workspaces.ts`) treats a deleted workspace as "not a member", so its posts (scheduled ones too), connected accounts and history are hidden everywhere at once; pending invites are revoked. Rows and encrypted tokens are kept — see §9.8 for the purge job. No scheduler exists yet; when one is built it must skip deleted workspaces.
- Removing a member (or a member leaving) takes effect on their next request — membership is checked on every request, so there's no session to revoke. Accounts they connected and posts they made stay with the workspace.

**Permission matrix:**

| Action | OWNER | ADMIN | MEMBER |
|---|:-:|:-:|:-:|
| View integrations, compose/post, view history | ✅ | ✅ | ✅ |
| Connect / disconnect platform accounts | ✅ | ✅ | ❌ |
| Invite, revoke invites, list members & invites, remove members, change roles | ✅ | ❌ | ❌ |
| Rename / delete workspace | ✅ | ❌ | ❌ |
| Leave workspace | ❌ | ✅ | ✅ |

**Endpoints** (non-members get 404 on everything under a workspace; members lacking the role get 403):

| Endpoint | Who |
|---|---|
| `POST /api/workspaces {name}` — create; caller becomes owner | any signed-in user |
| `PATCH /api/workspaces/:id {name}` — rename | owner |
| `DELETE /api/workspaces/:id` — soft delete; 409 for Personal | owner |
| `POST /api/workspaces/:id/leave` — 409 for the owner | admin, member |
| `GET /api/workspaces/:id/members` | owner |
| `PATCH /api/workspaces/:id/members/:userId {role}` — 409 on the owner | owner |
| `DELETE /api/workspaces/:id/members/:userId` — 409 on the owner | owner |
| `GET /api/workspaces/:id/invites` — pending, unexpired | owner |
| `POST /api/workspaces/:id/invites {email, role}` — returns `added` (existing account, membership created now) or `invited` (pending 7 days). Re-inviting refreshes expiry + role. 409 for Personal or an existing member. **Rate-limited 20/hour per user** (`rateLimitByUser`) | owner |
| `DELETE /api/workspaces/:id/invites/:inviteId` — revoke | owner |
| `DELETE /api/workspaces/:id/integrations/:accountId` and `/api/auth/{platform}?workspaceId=` (start + callback) | owner, admin |

- `/api/me` returns `role` (`OWNER`/`ADMIN`/`MEMBER`) and `isPersonal` per workspace instead of `isOwner`, and omits deleted workspaces.
- V1 sends no invite email — the owner shares the app link. Email delivery rides on the Phase 4 Resend/SendGrid item.

**Frontend:**
- `/w/:workspaceId/settings` (`routes/workspace-settings.tsx`, "Settings" in the sidebar). Owner: rename, invite form (email + role, "Copy app link"), pending invites + revoke, members with role dropdown + remove, delete. Personal workspace: rename only, plus a note to create a new workspace to collaborate. Admin/member: their role and a Leave button.
- `/workspaces/new` (`routes/new-workspace.tsx`), linked from "+ New workspace" in the sidebar and the profile page; lands on the new workspace's settings.
- Dashboard hides Connect/Reconnect/Disconnect for MEMBERs; the `*_connect_forbidden` toast now covers "not an owner/admin" as well as "removed".
- `useWorkspace()` (active workspace's `role`/`isPersonal` from `/api/me`) and `apiErrorMessage()` (shows the backend's `{ error }` message) are the shared helpers. Every change refetches `/api/me`; leave/delete navigate to `/`.
- Confirmations use `window.confirm` — there's no dialog component yet.

### 9.8 Later / not V1

- **Member cap per workspace, set by pricing tier (V2).** e.g. Free = just you, Pro = 5, Agency = 25. Enforce in `POST …/invites` (count memberships + pending invites) and return a clear "upgrade" error.
- **More roles** (documented Sep 29, not planned yet), with when each would earn its place:
  - **CONTRIBUTOR** — drafts only, can't publish. A freelance copywriter whose posts need sign-off.
  - **APPROVER** — approves/rejects drafts before they go out. An agency lead reviewing the week's queue.
  - **CLIENT / GUEST** — sees and approves posts in their own workspace only. The brand's marketing manager signing off on content.
  - **VIEWER / ANALYST** — read-only history and analytics. A stakeholder who only wants reports.
  - **BILLING** — plan and invoices only. The agency's accountant, once pricing tiers exist.
  - Contributor/approver/client imply a draft → approval → publish workflow on posts, which doesn't exist yet.
- Ownership transfer (deliberately not in V1).
- Purge job for soft-deleted workspaces: revoke platform tokens and hard-delete rows after a grace period.
- Audit log.
- Account deletion (`DELETE /api/me`: revoke platform tokens, delete data) — needed before Meta App Review, which requires a data-deletion callback URL and a privacy policy.
- Other login methods (would move `google_sub` into an `auth_identities` table).

---

## 10. Multi-Posting (Post Groups) & Scheduling

> **Status (Sep 29, 2026):** planned, not built. Replaces the single-account composer and the single-platform `POST /api/workspaces/:id/posts`. This is the §1 "Fan-Out Dispatcher" and the §6 "Backend-Side Aggregation" made concrete, with dispatch moved onto BullMQ so scheduling uses the same path.

### 10.1 Decisions (Sep 29, 2026)

1. The media-type-first multi-post flow **replaces** `composer.tsx`. A single-account post is a group with one target.
2. **Per-platform caption overrides**: one shared caption plus an optional override per target (mainly for Threads' 500-char limit).
3. Pre-submit validation is **all-or-nothing**: if any target is invalid the whole submit is rejected, and the UI offers a one-click "deselect invalid targets".
4. **Manual, per-target retry only.** No automatic re-publishing, because a retry after a lost callback can duplicate a live post.
5. Video to Instagram is always a **Reel**. YouTube Shorts are **double-verified**: the user picks Video or Short, and a Short must also pass a real dimension/duration probe (§10.5).
6. **Several accounts on the same platform** may be selected (for example two Facebook Pages). If one Instagram account is connected twice (Facebook Page login and Instagram Login share `platformAccountId`, see §2.2), it is **silently posted to once**.
7. **Stories stay Instagram-only**: choosing "Story" only offers Instagram accounts.
8. Dispatch goes through **BullMQ**, and **scheduling ships with this feature**.
9. **No live-post permalinks** yet.

### 10.2 Data model

A new parent `PostGroup` holds what the user wrote once. The existing `Post` stays the per-target row, so the n8n payloads, the `post_id` in callbacks, and the video-status poller keep keying on `Post.id` unchanged.

```
PostGroup (new)                      Post (existing — one per target account)
- id, workspaceId, createdByUserId   + groupId -> PostGroup
- contentKind: TEXT|IMAGE|CAROUSEL|    connectedAccountId
  VIDEO|STORY                          mediaType   (platform-specific, e.g. IG REELS)
- caption (shared)                     caption     (effective: override ?? shared)
- mediaUrls                            platformOptions (YouTube title/privacy/format…)
- status (aggregated, §10.4)           status
- scheduledFor (null = now)
- idempotencyKey (unique per workspace)
- cancelledAt
```

- `PostStatus` gains `CANCELLED`. `PostGroup.status` uses the same enum.
- Migration: hand-written SQL plus `prisma migrate deploy` (never `migrate dev`, which asks for a DB reset here). Every existing `Post` is backfilled into a one-target group, so History reads a single shape.
- `mediaUrls` stay on `PostGroup` only. `Post` keeps its copy for now so the n8n payload builders don't change, and it is dropped later.

### 10.3 Content kind → per-platform media type

| Kind | Facebook | Instagram | Threads | LinkedIn | YouTube |
|---|---|---|---|---|---|
| Text | TEXT | ✗ | TEXT | TEXT | ✗ |
| Image | IMAGE | IMAGE | IMAGE | IMAGE | ✗ |
| Carousel | CAROUSEL | CAROUSEL | CAROUSEL | CAROUSEL | ✗ |
| Video | VIDEO | REELS | VIDEO | VIDEO | VIDEO or SHORTS (user picks, §10.5) |
| Story | ✗ | STORIES | ✗ | ✗ | ✗ |

This table replaces `SUPPORTED_MEDIA_TYPES` in `routes/posts.ts` and `MEDIA_TYPES_BY_PLATFORM` in `composer.tsx`. It lives in one backend module and is served by `GET /api/capabilities` (kinds, platforms, caption limits, carousel min/max). The frontend renders from that response, so its allowlist can't drift again.

### 10.4 API & dispatch flow

```
GET    /api/capabilities
POST   /api/workspaces/:ws/post-groups                            create (now or scheduled)
GET    /api/workspaces/:ws/post-groups                            History
GET    /api/workspaces/:ws/post-groups/:id                        live results panel poll
POST   /api/workspaces/:ws/post-groups/:id/cancel                 scheduled only
POST   /api/workspaces/:ws/post-groups/:id/targets/:postId/retry  FAILED targets only
```

**Create** (`{ idempotencyKey, contentKind, caption, mediaUrls, scheduledFor?, targets: [{ connectedAccountId, captionOverride?, youtubeOptions? }] }`):

1. **Idempotency**: a repeated `(workspaceId, idempotencyKey)` returns the existing group (double-click or network retry never publishes twice).
2. **Validate every target** and collect all errors, not only the first. Checks: account belongs to the workspace and isn't disconnected; token isn't past `tokenExpiresAt` (and for scheduled posts, won't expire before `scheduledFor`); kind supported; effective caption within that platform's limit (Instagram 2,200 chars and 30 hashtags, Threads 500, LinkedIn 3,000, YouTube description 5,000 plus title 100); carousel count within the strictest selected platform's range; YouTube options present; Shorts probe (§10.5); media URL reachable with a matching content type (one HEAD request, not N platform failures). Any error → `400 { targets: [{ connectedAccountId, errors[] }] }`, and nothing is written.
3. **Dedupe Instagram** targets on `platformAccountId`, silently keeping the first.
4. **One transaction** creates the group and N `Post` rows (`SCHEDULED` if `scheduledFor` is set, else `PROCESSING`).
5. **Enqueue one BullMQ `publish` job per target** (`jobId = publish:<postId>:<attempt>`, `delay = scheduledFor - now` or 0, `attempts: 1` per decision 4). The route returns 201 immediately; the frontend polls for results.

**`publish` worker** (per target; concurrency around 10, so one group's targets run in parallel):

- Skip if the group is cancelled or its workspace is soft-deleted (§9.7). The target becomes `CANCELLED`.
- Re-check the account at send time (it may have been disconnected or its token may have expired since scheduling). A failure here fails that target only.
- Build the payload and call n8n with `AbortSignal.timeout(15s)`. A throw means a `FAILED` log for this target only.
- On a successful hand-off, enqueue a **callback-deadline job** (`deadline:<postId>:<attempt>`, around 20 minutes for text/image, longer for video) that marks the target `FAILED — no response from platform workflow` if it is still `PROCESSING`.

**Aggregation**: a single `recomputeGroupStatus(tx, groupId)` runs after every target change (dispatch failure, webhook, video poller, deadline job, cancel). It runs inside the same transaction and first takes `SELECT … FOR UPDATE` on the group row, because two callbacks arriving together would otherwise both read a stale sibling status. Rules:

- any target `SCHEDULED` → `SCHEDULED`
- any target `PROCESSING` → `PROCESSING`
- all `CANCELLED` → `CANCELLED`
- all `PUBLISHED` → `PUBLISHED`
- all `FAILED` → `FAILED`
- otherwise → `PARTIAL_FAILURE`

**Webhook hardening** (`routes/webhooks.ts`):

- An unknown `post_id` returns 404, not 500 from `findUniqueOrThrow`.
- A duplicate callback (the target already has a final log with the same outcome) is a no-op.
- A **late `SUCCESS` after the deadline job already failed the target overrides it to `PUBLISHED`**, because the post really went out.

**Retry**: only for `FAILED` targets. The old `PostLog` rows are kept as attempt history, then a new `publish` job is enqueued. If the failure was the callback-deadline timeout, the UI warns first: "this may already be live — check the platform before retrying".

### 10.5 YouTube Shorts double verification

- **Frontend (instant feedback)**: load the URL into a hidden `<video preload="metadata">` and read `videoWidth`, `videoHeight` and `duration` on `loadedmetadata`. Reading metadata needs no CORS (only canvas pixel reads do). If the video isn't vertical/square or runs over 3 minutes, the "Short" choice shows an error.
- **Backend (authoritative)**: `ffprobe -v error -select_streams v:0 -show_entries stream=width,height:stream_side_data=rotation:format=duration -of json <url>`, with a timeout. Swap width and height when rotation is ±90 (phone videos are often stored landscape with a rotation flag). Accept only `height >= width` and `duration <= 180s`. An unreachable URL or a probe failure is a validation error, not a silent pass.
- ffprobe becomes a runtime dependency of the backend image.
- The same probe later feeds §3 "Per-Platform Media Fitting" step 1 (aspect-ratio warnings for Instagram and others).
- If the user picks "Video" but the file is vertical and at most 3 minutes, show an info note: YouTube will likely classify it as a Short anyway.

### 10.6 Scheduling

- **Timezone**: stored in UTC; picked and displayed in the browser's local timezone.
- **Allowed range (default)**: at least 2 minutes and at most 90 days ahead.
- **Durability**: Postgres is the source of truth and BullMQ delayed jobs are only the trigger. Redis should run with AOF persistence. A reconciler on startup and every 5 minutes finds `SCHEDULED` targets whose `scheduledFor` has passed and that have no pending job, then enqueues them, so a Redis flush or an overlong downtime can't silently drop posts. A second pass does the same for `PROCESSING` targets (§6 "Lost jobs"). A "post now" target whose publish job was lost is sent when the reconciler finds it, however late; only scheduled ones have the 1-hour lateness check.
- **Late firing (default, to confirm)**: a job running more than 1 hour past `scheduledFor` (for example the backend was down) fails that target with "missed its scheduled time" instead of posting stale content.
- **Cancel**: allowed while the group is `SCHEDULED`. It removes the pending jobs and marks the targets `CANCELLED`. A target already sent can't be cancelled.
- **Edit (default, to confirm)**: V1 edits a scheduled post as cancel-and-recreate, with the form pre-filled.
- **Re-checked at send time**: account connection, token expiry and media URL reachability (a hosted file may have been deleted after scheduling).

### 10.7 Frontend

1. **Kind**: cards for Text, Image, Carousel, Video and Story.
2. **Accounts**: checkboxes grouped by platform. Unsupported, expired or disconnected accounts are shown disabled with the reason.
3. **Content**: shared caption and media URL(s), then one tab per selected account for its caption override, YouTube fields (title, Video/Short, privacy, category, made-for-kids, tags) and per-platform limit counters.
4. **When**: "Post now" or a date-time picker.
5. **Submit**: a 400 lists the errors per target and offers "Deselect invalid targets". On success, a live results panel on the same page shows one row per target (spinner, then ✅, or ❌ with the error and Retry), polling `GET /post-groups/:id` every 3s until nothing is `PROCESSING`.
6. **History**: one card per group with an aggregated pill (Scheduled, Processing, Published, Partial, Failed, Cancelled) that expands to per-target rows. The 5s refetch runs only while some group is `SCHEDULED` or `PROCESSING` and is due soon.

### 10.8 Build order

1. Schema, migration and backfill.
2. Capabilities module and `GET /api/capabilities`.
3. `publish` queue and worker, callback-deadline jobs, and `recomputeGroupStatus`; the webhook and video poller switched over, plus webhook hardening.
4. `POST /post-groups` (validation, Instagram dedupe, idempotency, ffprobe) plus list, get, cancel and retry.
5. Scheduling reconciler.
6. Frontend: new composer flow and results panel, then grouped History with retry and cancel.
7. Remove the old `POST /posts` and old composer code; update history.md.

### 10.9 Failure messages and retry limit (Sep 30, 2026)

- **Readable errors.** `PostLog.errorMessage` keeps n8n's raw failure text (status, response body, node name, sometimes the JS stack). `backend/src/lib/platform-error.ts` turns it into one short sentence when a post group is serialized. Its `ERROR_RULES` table (first match wins) matches on platform, failing n8n node, HTTP status and/or text. Examples: expired tokens → "reconnect it", rate limits, a YouTube quota, LinkedIn's video size range, unreadable media (a `Download`/`Probe` node failing). Otherwise it falls back to the platform's own `message` from the response body, then to a sentence per status code. New known failures go in that table.
- **Retry cap.** Each target gets at most **5 sends** (`MAX_ATTEMPTS` in `service/post-groups.ts`): the first send plus 4 manual retries. The API exposes `canRetry` per target. Past the cap, the retry endpoint returns 409 and History shows "Retry limit reached — create the post again" instead of the Retry button.

## 11. Media Uploads to S3 (Sep 29, 2026)

The composer's "public URL" fields are gone: users pick files, the browser uploads them straight to a private S3 bucket, and the backend hands n8n presigned GET URLs in the same `media_urls` field as before — **no n8n workflow changes**. Cropping/per-platform fitting (§3 steps 2-4) and the YouTube/LinkedIn streaming relay (§3) are deliberately later phases.

### 11.1 Decisions (Kushagra, Sep 29)

| Question | Decision |
|---|---|
| URL input | Replaced completely — uploads only (old posts keep their `media_urls`) |
| Limits | Images 8 MB, videos 1 GB |
| Types | JPEG / PNG / WebP, MP4 / MOV. HEIC rejected with an "export as JPEG" hint |
| Library | None — uploads are scoped to the post being composed |
| Retention | 15 days after the post is sent |
| Resilience | Multipart with per-part retries; no resume across page reloads |
| Part size | `max(16 MiB, ceil(size / 10,000))` — always 16 MiB (≤ 64 parts) at the 1 GB cap |

### 11.2 Storage client

AWS SDK v3 (`@aws-sdk/client-s3`, `s3-request-presigner`, `s3-presigned-post`) rather than Bun's native S3 client (§1): Bun's client can presign a plain PUT but not a POST policy (needed to enforce `content-length-range`) nor multipart `UploadPart` URLs. The client sets `requestChecksumCalculation: "WHEN_REQUIRED"` so the SDK's default CRC32 isn't baked into presigned URLs the browser can't satisfy. Credentials come from the default chain — `AWS_PROFILE` in dev, the instance/task role in production; no keys in `.env`.

### 11.3 Bucket (`infra/media-bucket.yaml`, CloudFormation)

Private (public access blocked, `BucketOwnerEnforced`, SSE-S3, TLS-only policy). CORS allows the frontend origin(s) GET/HEAD/PUT/POST and **exposes `ETag`** (the browser needs each part's ETag to complete a multipart upload). Lifecycle: abort incomplete multipart uploads after 1 day; a 120-day backstop expiration (must stay above 90-day scheduling + 15-day retention). A managed policy (`s3:PutObject/GetObject/DeleteObject/AbortMultipartUpload` on objects, `s3:ListBucket` so HEAD on a missing key is 404 not 403) is output for the backend's runtime role.

### 11.4 Upload flow (two-phase)

1. `POST /api/workspaces/:id/media` `{filename, contentType, sizeBytes}` → creates a `media_assets` row (`PENDING`) with a server-generated key `<workspaceId>/<assetId>.<ext>` (the filename is only a column). Returns either
   - images: a presigned **POST** whose policy pins the exact size and content type, or
   - videos: a multipart upload with one presigned PUT URL per part (URLs valid 2 h).
2. The browser uploads (XHR for progress; 4 parts in parallel; retries 1 s / 3 s / 8 s on network errors, 429 and 5xx).
3. `POST /media/:assetId/complete` (with part ETags for videos) → completes the multipart upload, HEADs the object (size must match), sniffs the first 16 bytes (magic bytes must match the declared type — catches a renamed HEIC), marks the row `READY`. Any mismatch deletes the object.
4. `DELETE /media/:assetId` removes an unattached upload (the composer's remove button).

Rate limit: 120 upload starts per user per 10 min.

### 11.5 Posting, dispatch and retention

- `POST /post-groups` takes `mediaAssetIds` (ordered) instead of `mediaUrls`. Validation requires READY, unattached assets of this workspace, the right kind (video vs image), and adds a per-target error for **Instagram + non-JPEG** (its publishing API is JPEG-only). The Shorts ffprobe runs against a 15-minute presigned URL.
- The group create and the asset attach (`group_id`, `position`, `expires_at`) run in one transaction; the attach is a conditional update so two posts can't claim the same file.
- The publish worker signs fresh GET URLs (6 h) **at dispatch time**, so scheduled posts and retries never carry stale URLs. A post whose files were already deleted fails with a readable error.
- Retention: `expires_at = (scheduledFor ?? now) + 15 days`, counted from send time — an S3 lifecycle rule counted from upload time would delete media of posts scheduled more than 15 days out.
- Hourly cleaner (`service/media.ts`): PENDING rows older than 24 h (aborting their multipart upload), READY-but-never-attached rows older than 24 h, and expired rows whose group has nothing SCHEDULED or PROCESSING. Postgres, not an S3 listing, is the index of what exists.

### 11.6 Known limits / follow-ups

- WebP on Facebook, LinkedIn and Threads is untested.
- In dev, presigned URLs signed with temporary `aws login` credentials stop working when that session expires (scheduled posts need long-lived credentials — a role in production).
- Next: per-platform media fitting (§3 steps 2-4, planned in §12) and the streaming relay for YouTube/LinkedIn video (§3).

## 12. Per-Platform Media Fitting — Implementation Plan (Sep 30, 2026, planning only)

Turns §3 "Per-Platform Media Fitting" into buildable steps on top of §10 (post groups) and §11 (S3 uploads). Goal: before posting, the user sees how each file will look on every selected platform, and can crop it or blur-pad it per platform. The upload in S3 is never changed. Each target stores its fit settings, and the fitted files are rendered by a worker before dispatch.

### 12.1 What already exists

- `components/media-picker.tsx` keeps each picked `File` plus a blob `previewUrl`, so previews and the cropper work on the local file: no S3 download and no CORS.
- `composer.tsx`'s `useVideoShape` already reads a video's width, height and duration in the browser (Shorts check, §10.5).
- `lib/media-probe.ts` `probeVideo` (ffprobe, rotation-aware) runs at group create for the Shorts check only.
- `lib/capabilities.ts` + `GET /api/capabilities` is the single source of platform rules. Fit rules go here too, so the composer can't drift from the backend.
- Each target's publish job already signs its own URLs at send time (`queue/publish-worker.ts` → `service/media.ts` `mediaUrlsForDispatch`). The only change is which object gets signed: the target's rendition if it has one, else the master. Signing is a local HMAC with no S3 call, and uncropped targets all point at the one master object. Nothing is stored twice.
- Instagram + non-JPEG image is a hard validation error today (§11.5).

### 12.2 Surfaces and fit rules (`capabilities.ts`)

A **surface** is a (platform, media type) pair, e.g. `INSTAGRAM/STORIES`. Each one gets a fit rule, served in `/api/capabilities`:

```ts
interface SurfaceFit {
  minRatio: number;          // width / height the platform accepts
  maxRatio: number;
  enforced: boolean;         // true: the API rejects out-of-range media; false: the platform crops or letterboxes it on display
  presets: { label: string; ratio: number | null }[]; // cropper choices, first is the default; null = keep original
  outputWidth: number;       // render width; height follows the chosen ratio
  safeZone?: { top: number; bottom: number };         // fraction of the frame covered by platform UI
  sameRatioAcrossCarousel?: boolean;                  // Instagram crops every item to the first one's ratio
}
```

Starting values (re-check each against the platform's current docs when building):

| Surface | Accepts | Enforced | Presets | Notes |
|---|---|---|---|---|
| IG IMAGE / CAROUSEL | 4:5 – 1.91:1 | yes | 4:5, 1:1, 1.91:1 | carousel: one ratio for all items |
| IG REELS | wide range, shown 9:16 | no | 9:16, original | safe zone top ~14%, bottom ~20% (caption) |
| IG STORIES | wide range, shown 9:16 | no | 9:16, original | safe zone top/bottom ~14% |
| FB IMAGE / CAROUSEL / VIDEO | any | no | original, 4:5, 1:1, 1.91:1 (video: 16:9, 9:16) | feed crops tall media to 4:5 |
| THREADS IMAGE / CAROUSEL / VIDEO | any | no | original, 4:5, 1:1 | |
| LINKEDIN IMAGE / CAROUSEL / VIDEO | any | no | original, 1.91:1, 1:1, 4:5 | |
| YT VIDEO | any | no | original, 16:9 | |
| YT SHORTS | ≤ 1:1 (vertical/square) | yes (§10.5) | 9:16, 1:1 | a landscape video + 9:16 crop becomes Short-eligible |

### 12.3 Data model

**`media_assets` gains probed dimensions:** `width`, `height` (display orientation, with EXIF orientation / rotation flag applied) and `duration_seconds` (video). They're filled at `POST /media/:id/complete`. Images are ≤ 8 MB, so the backend downloads them and reads `sharp().metadata()`. Videos use the existing `probeVideo`. The Shorts check and fit validation then read stored values instead of probing on every create. Old rows stay null and are treated as "unknown, no fit check".

**New `media_fits`** (one row per target × asset, only when the file isn't sent as-is):

```
MediaFit
- id
- postId        -> Post (the target)
- mediaAssetId  -> MediaAsset
- mode          CROP | PAD
- ratio         output width / height
- x, y, w, h    Float, 0-1, relative to the display-oriented master (CROP: region kept; PAD: whole frame)
- renditionId?  -> MediaRendition
- unique(postId, mediaAssetId)
```

No row means the original is sent, which is today's behaviour. Relative coordinates keep settings independent of output size, and they're what `react-easy-crop` returns. Fits are stored **per target (account)**, so each account can have its own crop. The composer still edits one fit per surface by default (§12.6), so the common case costs one click.

**New `media_renditions`** (rendered files):

```
MediaRendition
- id, mediaAssetId, specHash (unique with mediaAssetId)
- key          `<workspaceId>/<assetId>/r/<specHash>.<jpg|mp4>`
- status       PENDING | READY | FAILED | DELETED
- width, height, sizeBytes, error?
```

`specHash` = hash of (mode, rounded rect, ratio, output size, format). Targets with the same fit, e.g. two Instagram accounts that weren't customized, share one render. A new file only exists when an account's fit actually differs. The hourly cleaner (§11.5) deletes renditions together with their master.

### 12.4 API and validation

- `GET /api/capabilities` gains `surfaces`.
- `POST /post-groups`: each target gains `mediaFits?: [{ mediaAssetId, mode, ratio, rect }]`.
- Per-target checks (collected like §10.4, all-or-nothing):
  - The rect is inside 0–1 and matches `ratio` × the master's dimensions (±1%).
  - On an enforced surface, the effective ratio (the fit's ratio, else the master's) is within range. There is no automatic fix: out-of-range media without a fit is an error until the user picks crop or pad.
  - Instagram carousels use one ratio for every item.
  - The Shorts check uses the effective ratio.
- **Instagram images are always rendered to JPEG**, even without a crop (a plain "convert" rendition). This removes today's "Instagram only accepts JPEG" error.
- Editing a scheduled post (cancel-and-recreate, §10.6) pre-fills the fits.

### 12.5 Rendering

- **Server-side for images and video (decided, §12.9).** The browser only sends the fit; it never renders or uploads a cropped copy. One pipeline covers both media kinds, the user uploads once, and re-editing a fit never re-uploads.
- **Queue:** a new `render` BullMQ queue + worker (`queue/render-queue.ts`, `queue/render-worker.ts`), concurrency 1–2 and separate from `publish`, because ffmpeg saturates CPU. It can later become its own deployment scaled on queue depth by KEDA (§5).
- **Render eagerly at create:** right after the group transaction, enqueue one job per distinct rendition (`jobId = render:<renditionId>`, so it dedupes). Scheduled posts are ready long before send time, and render failures show up early. The §10.6 reconciler also re-enqueues `PENDING` renditions.
- **Publish worker:**
  - A rendition still `PENDING`: `moveToDelayed(now + 15 s)` until a render deadline (~5 min image, ~30 min video).
  - `FAILED` or past the deadline: the target fails with a readable message (new `ERROR_RULES` entries, §10.9).
  - Otherwise `mediaUrlsForDispatch` signs the rendition's key when the target has one, else the master's.
  - n8n payloads don't change.
- **Images (`sharp`):**
  - `.rotate()` first (EXIF auto-orient, so the coordinates match what the browser showed).
  - CROP: `extract` → `resize(outW, outH)`.
  - PAD: a blurred, darkened `cover` copy as background with a `contain` copy composited in the centre.
  - Output JPEG (mozjpeg, q≈90) in sRGB with metadata stripped.
- **Video (`ffmpeg`, reads the presigned URL, writes a temp file, multipart-uploads to S3):**
  - CROP: `crop=w:h:x:y,scale=W:H,setsar=1`.
  - PAD: `split[a][b];[a]scale=W:H:force_original_aspect_ratio=increase,crop=W:H,boxblur=20:5[bg];[b]scale=W:H:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`.
  - Encoding: `-c:v libx264 -preset veryfast -crf 20 -c:a aac -movflags +faststart`. ffmpeg auto-rotates by default, matching the display-oriented coordinates.
  - The timeout scales with duration, and the worker needs temp disk of about 2× the input size.
- No new `PostStatus`. The results panel shows "Preparing media…" while a target's renditions are `PENDING`.

### 12.6 Frontend

1. **Preview grid** (`components/media-fit/`): shown once media and at least one account are picked. Plain ratio frames with safe-zone bands; no mock platform UI (avatar, caption, buttons).
   - One tile per distinct surface among the selected targets. A tile applies to every selected account on that surface. "Customize for this account" splits one account off into its own tile, and "Reset" merges it back.
   - Each tile is a frame at the fit ratio showing the local blob, CSS only (no canvas):
     - CROP: `object-fit: cover` positioned from the rect.
     - PAD: a CSS-blurred copy behind `object-fit: contain`.
     - Original: the platform's own display behaviour.
   - Carousels page through items.
   - 9:16 surfaces overlay striped safe-zone bands.
   - Badges: "Fits", "Platform will crop this", "Instagram will reject this — crop or pad".
2. **Cropper dialog** per tile, using `react-easy-crop` (it handles `<video>` too and returns relative crop areas): preset ratio chips from `surfaces`, a Crop / Blur-pad toggle, zoom, and a safe-zone overlay. Carousels choose one ratio, then position each item.
3. **Defaults:**
   - Enforced surface with out-of-range media: nothing is pre-applied. The tile says "Instagram will reject this — choose Crop or Blur-pad" and submit stays blocked until the user picks.
   - Images on 9:16 surfaces (Stories, Reels) whose ratio differs from 9:16: default to **blur-pad**, since cropping a wide photo to 9:16 loses most of it. The user can switch to crop.
   - Everything else: send the original.
4. Submit sends `mediaFits` per target. The preview and the render use the same relative rect, so what the user sees is what gets rendered.

### 12.7 Build order

1. **Probe + warnings** (usable on its own): dimension columns + migration (hand-written SQL + `migrate deploy`), probing at upload complete, `surfaces` in capabilities, a read-only preview grid with badges and safe zones, enforced-range validation, and the Shorts check switched to stored dimensions.
2. **Cropper + rendering for images and video** (one release, decided §12.9): `media_fits` + `media_renditions`, API field + validation, cropper dialog with per-account customization, render queue/worker with `sharp` and `ffmpeg` (crop and blur-pad, temp-disk handling, render deadline), per-target dispatch URLs, Instagram JPEG conversion, the "Preparing media…" state, cleaner support. Internally, build and test images first, since they're the faster loop, then add video before shipping.
3. **Smart defaults and extras:**
   - `sharp`'s attention strategy (or `smartcrop.js` in the browser) positions the default crop.
   - AutoFlip-style video reframing later.
   - Generative outpainting as a paid extra, never the default.

### 12.8 Risks

- `sharp` under Bun: check that its prebuilt libvips loads in the backend runtime before building on it.
- Portrait phone photos (EXIF orientation) and rotated phone videos are the classic mismatch between browser preview and server output. Test both first.
- Video re-encoding is slow and CPU-heavy (a 1 GB 4K file can take minutes) and loses a little quality. It only runs when the user actually crops or pads a video. Shipping video in the first release makes this the release's biggest risk; size the render worker's CPU and disk before launch.
- Renditions add storage, with the same 15-day retention as their master.

### 12.9 Decisions (Kushagra, Sep 30)

| Question | Decision |
|---|---|
| Where cropped files are made | **Server** (`sharp` / `ffmpeg`) from the master, for images and video. The browser sends only the fit. Browser-side canvas cropping was rejected: it can't handle video, and it re-uploads on every edit. |
| Fit granularity | **Editable per account.** Default is one fit per surface shared by its accounts, with "customize for this account". Identical fits share one rendition. Uncropped targets share the master. |
| Out-of-range media on a strict surface | **User chooses** crop or blur-pad. No automatic crop; submit is blocked until they choose. |
| Video in the first release | **Yes**, together with images. |
| Preview style | **Plain ratio frames** with safe-zone bands, no mock platform UI. |
| Story / Reels images | **Blur-pad by default** when not 9:16. |
| Instagram images | **Always converted to JPEG** by the render worker, even uncropped. This replaces the §11.5 "JPEG only" validation error. |
| Per-target presigned URLs | Not a cost concern. Signing is local, and uncropped targets point at the same S3 object. |

### 12.10 Step 1 as built (Sep 30, 2026)

- **Dimensions at upload.** Migration `20260930090000_add_media_dimensions` adds `media_assets.width`, `height` and `duration_seconds`. `POST /media/:id/complete` fills them through `service/media.ts` `probeMediaAsset`:
  - Images: `sharp` metadata on the downloaded object, EXIF-oriented (`autoOrient`). `sharp` is a new backend dependency, confirmed working under Bun.
  - Videos: the existing rotation-aware `probeVideo` (ffprobe) on a 15-minute presigned URL.
  - A file that can't be measured is rejected and deleted, like a failed magic-byte check.
  - The `MediaAsset` API response now includes the three fields.
- **Fit rules.** `lib/capabilities.ts` `SURFACE_FITS` defines, per platform and media type:
  - `display`: the ratio range shown whole.
  - `beyond`: what happens outside it, `CROP` or `LETTERBOX`.
  - `accepted`: the range the API refuses to go beyond. Set for Instagram feed/carousel (4:5-1.91:1) and LinkedIn video (1:2.4-2.4:1).
  - `safeZone`: set for Reels, Stories and Shorts.
  - `carouselUsesFirstRatio`: set for Instagram carousels.
  - These rules are served as `surfaces` in `GET /api/capabilities`. The ratio tolerance is 1%, so a 1080x1349 export still counts as 4:5.
- **Validation.** `POST /post-groups` adds a per-target error when a file is outside a surface's `accepted` range. Files uploaded before the migration have no dimensions and skip this check. The Shorts check reads the stored dimensions and only probes older uploads.
- **Composer.**
  - `media-picker.tsx` reads each file's dimensions in the browser as soon as it's picked, then replaces them with the backend's once the upload completes. This replaces the old Shorts-only `useVideoShape`.
  - The new `components/media-fit-preview.tsx` shows one tile per platform + media type under the media picker, covering the tile's accounts. Each tile has a frame per file at the shape the platform will show, drawn with CSS only.
  - Each tile gets a verdict: fits, cropped, letterboxed, or rejected. Shaded safe-zone bands appear on full-screen vertical surfaces.
  - Rejected shapes block submit with the same message the backend gives.
- **Not built yet:** cropping, padding and JPEG conversion (step 2 — built next, see §12.11).

### 12.11 Step 2 as built (Sep 30, 2026)

- **Data model (refines §12.3).** The fit spec lives on the rendition, and a thin join table says which target uses which one. This way the render worker never looks at posts, and identical fits share a row and a file without extra bookkeeping. Migration `20260930120000_add_media_renditions`:
  - `media_renditions`: `mode` (`CROP` | `PAD` | `CONVERT`), the crop rect (`crop_x/y/w/h`, 0-1 of the displayed master), output `width`/`height`, `content_type`, `key` = `<workspaceId>/<assetId>/r/<specHash>.<jpg|mp4>`, and `status` (`PENDING` | `READY` | `FAILED` | `DELETED`). Unique on `(media_asset_id, spec_hash)`.
  - `post_media_renditions (post_id, media_asset_id, rendition_id)`: a target with no row for a file sends the master.
- **Output size (`lib/render.ts` `renditionSpec`).** At most 1080 on the short edge and 1920 on the long one, never upscaled, even dimensions. `CONVERT` keeps the master's size. `specHash` covers mode, rect, size and type, so two targets with the same fit share one render.
- **Presets.** `SURFACE_FITS[...].presets` (served in `/api/capabilities`) lists the shapes the cropper offers:
  - feed images: 4:5, 1:1, 1.91:1
  - feed video: 4:5, 1:1, 16:9
  - Reels and Stories: 9:16
  - YouTube video: 16:9
  - Shorts: 9:16, 1:1

  The API only accepts a crop or pad at one of these.
- **API.** Each `POST /post-groups` target gains `mediaFits: [{ mediaAssetId, mode: CROP|PAD, ratio, rect? }]`. `service/media-fits.ts` `resolveTargetMedia`:
  - validates the fits: the shape must be a preset, the rect must be inside the picture and match the shape within 2%, the file must have stored dimensions, and each file can have one fit
  - drops no-op fits
  - adds a `CONVERT` for Instagram non-JPEG images, which replaces the old "JPEG only" error
  - checks each file's final shape against `accepted` and the Shorts rule

  The group transaction upserts renditions and links them. Pending renders are queued right after it commits.
- **Rendering (`queue/render-worker.ts`).** The `media-render` queue has concurrency 2 and 2 attempts, and one job per rendition.
  - Images: `sharp` auto-orients, then extract + resize (crop) or composites onto a blurred, darkened cover (pad). Output is always JPEG (mozjpeg q90, white background for transparent PNGs).
  - Video: `ffmpeg` reads a presigned URL of the master and crops/scales or blur-pads (H.264 CRF 20 veryfast, AAC, `+faststart`) into a temp file, which is streamed to S3 with `@aws-sdk/lib-storage`.
  - A reconciler re-queues `PENDING` renditions every 5 minutes. When a master is deleted, the media cleaner deletes its renditions too.
- **Publishing.**
  - The publish worker waits for this target's renditions by re-delaying its own job every 15 s. It gives up after 10 minutes for images and 45 for video with a readable failure.
  - A `FAILED` rendition fails the target. Retrying the target re-queues its failed renders.
  - `mediaUrlsForDispatch` signs the rendition's key when there is one, so n8n payloads are unchanged.
  - Targets expose `preparingMedia`, and History shows "Preparing media…".
- **Composer.**
  - Each preview tile has an **Adjust** button that opens `media-fit-dialog.tsx`: As uploaded / Crop / Blur-pad, a shape picker from the presets, `react-easy-crop` for images and video, a per-file strip for carousels, and a live platform-shaped preview with safe zones.
  - A tile's fit covers all its accounts. "Different for one account?" splits an account into its own tile, and "Use the same as other … accounts" merges it back.
  - Defaults: Stories images that aren't 9:16 start blur-padded. Everything else starts as uploaded, and a shape the platform refuses blocks submit until the user crops or pads it.
  - The tile previews draw crops and pads with CSS from the same rect the backend renders.
- **Verified:**
  - Validation rules checked in isolation.
  - Real renders through the running render worker against S3: PNG crop to 4:5, pad to 9:16 and JPEG convert, plus video crop to 9:16 and pad to 9:16. All came out at the expected sizes and codecs in about 4 s, and dispatch signed the rendition keys.
  - EXIF-rotated photos and rotated phone videos checked locally.
- **Not verified yet:** the composer's Adjust dialog in a browser, and a real post of a rendered file to each platform.

## 13. Per-Platform Posting Limits — Implementation Plan (Sep 30, 2026, planning only)

> **Status (Sep 30, 2026):** steps 1-5 built on branch `worktree-rate-limit-plan` (§13.10.1-13.10.5). Step 6 is deferred to V2 (§13.12). Makes the §5 "per-`(user, platform)` rate limiter" and "circuit breaker" concrete. Kushagra's decisions are in §13.9. Scope: Facebook, Instagram, Threads, LinkedIn and YouTube. Pinterest gets a policy row when it's wired.

**Goal:** a user should never lose an account for hours because the app sent too much, too fast. The backend holds every post back until the platform will accept it. It never sends one that would go over a limit.

### 13.1 What each platform enforces (checked against the official docs, Sep 30, 2026)

| Platform | Published limit | Window | Scope | Live check |
|---|---|---|---|---|
| Facebook Page | **No post-count limit is published.** Pages API calls: 4,800 × engaged users per 24 h (Business Use Case limit). The real risk is **spam detection** (§13.2). | rolling 24 h | per Page | `X-Business-Use-Case-Usage` header (`call_count`, `estimated_time_to_regain_access` in minutes) |
| Instagram | **100 API-published posts** (a carousel counts once). The same docs page also says 50 in its Limitations list, so plan for 50. | rolling 24 h | per IG account, counts posts from **every** app using it | `GET /<IG_ID>/content_publishing_limit` |
| Threads | **250 posts**, 1,000 replies, 100 deletes | rolling 24 h | per Threads profile | `GET /{id}/threads_publishing_limit` |
| LinkedIn (Share on LinkedIn, `w_member_social`) | **150 API calls per member** and 100,000 per app. It counts **calls, not posts**. An image post is about 3 calls, a video is 4+ plus the §6 poller's status checks. | calendar day, resets 00:00 UTC | per member | Developer Portal → Analytics. A 429 when over. |
| YouTube | **Project-wide**, shared by every user of the SaaS: 10,000 units/day, plus 100 `videos.insert`/day. The video-status poller also spends units (`videos.list`, about 11 per upload). Channels have their own unpublished upload cap (`uploadLimitExceeded`). The §5 case 3 audit gate applies before launch. | calendar day, resets 00:00 Pacific | per project + per channel | Cloud Console quotas |
| Pinterest *(not wired yet)* | Trial: a small daily budget **per app**, shared by every user. Standard: per user per minute. | day / minute | per app / per user | `x-ratelimit-remaining`, `x-ratelimit-reset` |

Sources: Meta Graph API "Rate Limits", Instagram "Content Publishing", Threads "Troubleshooting", YouTube "Quota Calculator", LinkedIn "API Rate Limiting". These numbers change without notice, so all of them live in one table (§13.3) that is easy to update.

### 13.2 Why the Sep 2026 block happened

`history.md` records Meta error **`368` / subcode `1390008`, "spam prevention"**, on Instagram and then the Facebook Page after several test posts in a few minutes. This isn't a counter that runs out. It's Meta's trust check reacting to **bursts**, **the same content repeated**, and **apps in development mode**. A daily cap alone would not have prevented it. What prevents it:

1. **Pacing**: a minimum gap between two sends to the same account, and a per-hour cap.
2. **Daily caps** set well below the published limits.
3. **A duplicate guard**: the same caption and media to the same account within 24 h is refused.
4. **A circuit breaker**: after one 368 or 429, the account is paused so nothing else is sent into the block and makes it longer.

### 13.3 Policy table (`backend/src/lib/posting-limits.ts`)

One record per platform, next to `capabilities.ts`: `{ perDay, window: "ROLLING_24H" | "UTC_DAY" | "PACIFIC_DAY", perHour, minGapSeconds, cost(mediaType), duplicateWindowHours }`. `cost` is 1 per post, except LinkedIn (API calls) and YouTube (units). Confirmed caps, deliberately about half the published limit:

| Platform | Our daily cap | Per hour | Min gap | Cost per post |
|---|---|---|---|---|
| Facebook Page | 25 posts | 4 | 5 min | 1 |
| Instagram | 25 posts (published: 50-100) | 5 | 3 min | 1 |
| Threads | 100 posts (published: 250) | 10 | 1 min | 1 |
| LinkedIn | 100 calls (published: 150), so about 25-30 posts | 4 | 5 min | text 1, image 3, carousel 1 + 2 per image, video 12 |
| YouTube channel | 6 uploads | 2 | 10 min | 1 |
| YouTube project (all users) | 80 `videos.insert` and 8,000 units | — | — | insert 1 + about 15 units of polling |

- `POSTING_LIMITS_PROFILE=dev` halves every number, and doubles each gap. Meta treats development-mode apps more strictly, and that is where the block happened.
- The caps are the same for everyone. Workspaces can't change them (§13.9 decision 2).

### 13.4 What a limit is keyed on

The platform counts per **platform account**, not per app user or per `ConnectedAccount` row. So the key is `(platform, platformAccountId)`:

- A Page connected in two workspaces, or an Instagram account connected through both Facebook Login and Instagram Login (§2.2), shares **one** budget. Otherwise two teams could each use "their" 25 and still trigger the block.
- YouTube also has an **app-wide** budget (`platformAccountId = "*"`), checked in addition to the per-channel one. Pinterest Trial will need the same when it's wired.
- Separately, an app-level abuse guard: `rateLimitByUser("post-groups", 30, 3600)` on `POST /post-groups`, using the existing middleware. This protects n8n. It's unrelated to platform limits.

### 13.5 Data model (hand-written SQL + `migrate deploy`, as usual)

```
dispatch_slots                          account_cooldowns
- id                                    - platform, platform_account_id   (PK)
- platform, platform_account_id         - until            timestamptz
- post_id, attempt                      - reason           ABUSE_BLOCK | RATE_LIMIT | QUOTA
- cost             int                  - message          (shown to the user)
- slot_at          timestamptz          - source_post_id
- content_hash     text                 - created_at
- released_at      timestamptz null
index (platform, platform_account_id, slot_at)
```

- A slot is a **reservation**: "this target may go out at `slot_at`". Window usage is `SUM(cost)` over unreleased slots in the window, so scheduled posts count against the day they will actually be sent.
- **Postgres, not Redis.** If Redis is flushed, the counters would drop to zero and allow exactly the burst we're guarding against. Postgres is already the source of truth for schedules (§10.6), and the volume is tiny.
- **Concurrency:** every reservation runs in a transaction that first takes `pg_advisory_xact_lock(hashtext(platform || ':' || platformAccountId))`. Two workers, two groups, or two backend replicas can't both take the last slot.

### 13.6 Where it's enforced

**`service/posting-limits.ts`** exposes `reserveSlot(tx, key, cost, earliest, contentHash)` → `slotAt`, `releaseSlot(postId, attempt)`, `getCooldown(key)`, `setCooldown(...)` and `usage(key)`. `reserveSlot` finds the earliest time ≥ `earliest` (and ≥ any cooldown) where the minimum gap, the hour and the day all have room. It searches at most 7 days ahead.

1. **Create (`POST /post-groups`, §10.4 step 2 and 4):**
   - The duplicate guard runs with the other validation. A matching `content_hash` (normalized caption + media asset ids) on the same account within 24 h is a target error: "You posted this to @page 2 hours ago". There is no "post anyway" (§13.9 decision 3).
   - Slots are reserved inside the transaction that creates the posts. The publish job's delay becomes `slotAt - now` instead of `scheduledFor - now`.
   - If `slotAt` is later than requested but within the **1 h auto-delay allowance** (§13.9 decision 1), the target is accepted. The response and results panel say "goes out at 14:05 (Instagram posting pace)".
   - Beyond the allowance, for example when the day's cap is full, it's a normal §10.4 target error with the next free time: "@brand has used today's 25 Instagram posts — next free slot tomorrow 09:12". The UI offers "Schedule for then" next to "Deselect".
2. **Publish worker (the final check):** before `markTargetProcessing`, re-read the cooldown and the slot.
   - If `slot_at` is still in the future, re-delay the job with `moveToDelayed` (the same mechanism as the render wait).
   - If the account is cooling down, **fail** the target with the reason and the resume time, and release its slot (§13.9 decision 4). This catches anything the cooldown sweep in §13.7 missed.
   - `MAX_SCHEDULE_LATENESS_MS` is measured from `slot_at`, so a post the limiter pushed back is never failed as "missed".
3. **Slot release:** the slot is released if the target fails **before** hand-off to n8n (disconnected, render failed, cancelled). The platform never saw it. After hand-off it's kept, even on failure, because the platform may already have counted the call.
4. **Retry:** takes a new slot. A retry can't bypass pacing.
5. **Cancel:** releases the group's future slots.

### 13.7 Circuit breaker (webhook + video poller)

n8n already sends the raw error text, so `routes/webhooks.ts` classifies it with the same kind of regex table as `platform-error.ts`. No n8n changes are needed for V1.

| Signal | Cooldown | Scope |
|---|---|---|
| Meta `code 368` (any subcode), "temporarily blocked" | **24 h** | account |
| Meta `4 / 17 / 32 / 613 / 80001`, HTTP 429 | `estimated_time_to_regain_access` if sent, else 1 h | account |
| Instagram publishing limit (`code 9`, subcode `2207042`) | until the oldest slot in the rolling 24 h leaves the window | account |
| Threads publishing limit | same, rolling 24 h | account |
| LinkedIn 429 | until 00:00 UTC | account |
| YouTube `uploadLimitExceeded` | 24 h | channel |
| YouTube `quotaExceeded` | until 00:00 Pacific | **all YouTube posts** (`"*"`) |

While an account is cooling down:

- **Setting a cooldown fails that account's waiting targets right away** (§13.9 decision 4): every `SCHEDULED` target whose `slot_at` is before `until` has its publish job removed, is marked `FAILED` with "Paused by Facebook until 14:05 tomorrow (flagged as spam) — retry after that", and releases its slot. Targets already handed to n8n are left alone. Scheduled posts after `until` are kept.
- Retrying a failed target while its account is still cooling down returns 409 with the resume time.
- The composer shows the account disabled: "Paused until 14:05 — Meta flagged rapid posting". A post scheduled after `until` is still allowed.
- Nobody can clear a cooldown early. Sending into a 368 makes it longer, and caps aren't adjustable per workspace either.

### 13.8 API and frontend

- `GET /api/workspaces/:ws/posting-limits` returns, for each connected account: `{ used, cap, window, resetsAt, nextSlotAt, cooldown: { until, reason, message } | null }`.
- **Dashboard:** a small usage bar on each account card ("Instagram 12 / 25 today"), and a paused badge.
- **Composer:** accounts that are paused, or have no slot within the allowance, are shown disabled with the reason. The "When" step shows "goes out around 14:05" for a target the limiter pushed back.
- **Results panel / History:** a target the limiter pushed back shows "Waiting for posting limit — goes out at 14:05" (status stays `SCHEDULED`, no new enum). A cooldown hit shows the reason and the resume time, not a generic failure.

### 13.9 Decisions (Kushagra, Sep 30)

1. **Limit hit on "Post now" or a schedule:** the post waits automatically if a slot opens within **1 hour**. Beyond that the target is rejected with the next free time.
2. **Caps:** the §13.3 numbers as written. **Workspaces can't change them.**
3. **Duplicate content** to the same account within 24 h is **blocked**, with no override.
4. **Cooldowns:** 24 h after a Meta 368. Posts waiting for a cooling-down account **fail** instead of waiting, so the user decides what to do. This applies to every cooldown reason, not only 368, so the behaviour is the same everywhere.
5. **Scope:** all five wired platforms (Facebook, Instagram, Threads, LinkedIn, YouTube) in the first build. Pinterest waits until it's wired.

### 13.10 Build order

1. `lib/posting-limits.ts` (policy table, window maths) + migration for `dispatch_slots` and `account_cooldowns`.
2. `service/posting-limits.ts` (`reserveSlot` with advisory lock, release, cooldowns) + tests for slot search: gap, hour, rolling vs calendar day, cooldown.
3. Wire into create (duplicate guard, reservation, allowance errors), the publish worker (pace re-delay, cooldown fail), retry and cancel. Add the per-user create limit.
4. Webhook/poller error classifier → cooldowns, plus the sweep that fails waiting targets. YouTube project-wide budget.
5. `GET /posting-limits` + frontend (dashboard usage, composer disabled/next slot, results panel and History messages).
6. **Deferred to V2 (Kushagra, Sep 30) — see §13.12.** Have n8n callbacks pass `X-Business-Use-Case-Usage` / `x-ratelimit-*` through (the §6 `usage` field) to pause proactively above 80 %. Before an Instagram/Threads publish when our own count is above 80 %, call `content_publishing_limit` / `threads_publishing_limit`. That catches posts made through other tools on the same account. Add Pinterest limits when it's wired.

### 13.10.1 Step 1 as built (Sep 30, 2026)

- **Migration `20260930170000_add_posting_limits`** (applied to the dev database): `dispatch_slots`, `account_cooldowns` and the `CooldownReason` enum, as in §13.5. Two changes from the sketch:
  - Timestamps are `TIMESTAMP(3)`, like every other table, not `timestamptz`.
  - `dispatch_slots` is unique on `(post_id, attempt, platform_account_id)`, because a YouTube target takes two slots: its channel's and the app-wide `"*"` one.
- **`lib/posting-limits.ts`:**
  - the §13.3 policy table, and LinkedIn's call cost read from `linkedin-poster.json`
  - `budgetsFor(platform, platformAccountId, profile)`
  - UTC and Pacific calendar days, with the DST changes handled
  - `fitsAt` / `nextFreeTime`, the slot search. It moved here from step 2 because it's pure maths.
  - `contentHash` + `mediaFingerprint` for the duplicate guard. Uploads keep no checksum, so a file is identified by its type, exact size, dimensions and duration. The same file uploaded again still matches.

  The file doesn't read `env`: callers pass `env.POSTING_LIMITS_PROFILE`, so it can be tested on its own.
- **YouTube app-wide budget** counts only `videos.insert` (80/day). The status polls' units (about 15 per upload) run out long after the inserts do.
- **`POSTING_LIMITS_PROFILE`** (`standard` | `dev`, default `standard`). `.env.example` suggests `dev` while the Meta app is in development mode.
- **Tests:** `bun test` (new `test` script), 22 cases in `lib/posting-limits.test.ts`: gap on both sides, hourly and rolling-24 h windows including scheduled sends, calendar-day resets, both Pacific DST days, and a brute-force check that `nextFreeTime` returns the earliest time that fits.
- **Not wired yet:** nothing reads or writes the new tables until steps 2-3.

### 13.10.2 Step 2 as built (Sep 30, 2026)

`backend/src/service/posting-limits.ts`:

- **`reserveSlot(tx, request)`** must run inside a transaction: the post-creating one, or its own. It:
  1. takes `pg_advisory_xact_lock(hashtext('<PLATFORM>:<accountId>'))` for each budget, in sorted order so the YouTube channel + `"*"` pair can't deadlock
  2. returns the existing slot if this post and attempt is already booked
  3. runs the duplicate check. Earlier attempts of the same post are ignored, so a retry isn't a duplicate of itself.
  4. starts the search after any active pause
  5. finds the earliest time every budget accepts (`nextFreeTimeForAll` in the lib)
  6. inserts one row per budget, or books nothing and returns `NO_SLOT` with `nextFreeAt` when that time is after `latest`

  Result: `{ ok: true, slotAt }` | `DUPLICATE { duplicateAt }` | `NO_SLOT { nextFreeAt, cooldown }`. Step 3 passes `latest = earliest + 1 h` (§13.9 decision 1).
- **`bookedSlotAt`** and **`releaseSlot`** are for the publish worker, cancel and failures before hand-off.
- **`setCooldown`** takes the same per-account lock and never shortens a pause that ends later. **`activeCooldown`** checks the account's own row and the app-wide `"*"` one.
- **`accountUsage`** returns `{ used, upcoming, cap, window, resetsAt, nextFreeAt, cooldown }` for the step 5 endpoint.
- `NODE_ENV` accepts `test` (set by `bun test`).
- **Tests:** 11 in `service/posting-limits.test.ts`, run against the dev database. Each run makes its own user, workspace, account and posts and deletes them afterwards. They cover:
  - the gap, idempotent re-booking, the duplicate rules and `latest`
  - release, LinkedIn's call-based daily cap, and YouTube's two rows
  - pauses (never shortened, the app-wide YouTube pause) and usage
  - 8 posts booking one account at the same moment. With the lock switched off this test fails: all 8 got the same time.

### 13.10.3 Step 3 as built (Sep 30, 2026)

The limiter now drives real posting.

- **Create (`POST /post-groups`).**
  - Inside the create transaction, after the posts and renditions, each target books a slot in `lockOrderKey` order. `earliest` is `scheduledFor` or now, and `latest` is `earliest + AUTO_DELAY_MS` (1 h). The content hash is the target's caption plus its files' fingerprints.
  - A duplicate, or no slot within the hour, throws `PostingLimitError`. That rolls back the whole create (all-or-nothing, like validation) and returns the usual 400. Each refused target gets a message and `nextFreeAt` (ISO, or null), for step 5's "Schedule for then".
  - Limit errors are only reported once validation passes, so a post with validation errors doesn't show its limit errors yet.
  - A "post now" target pushed past now becomes `SCHEDULED`. The group status is recomputed, and the job is queued with its `slotAt` as the delay. The transaction timeout is 15 s, because booking can wait on other posts to the same account.
  - New: `rateLimitByUser("post-groups", 30, 3600)`.
- **Messages** say how long ("in about 3 hours"), not what time, because the server doesn't know the user's timezone. `lib/posting-limits.ts` holds `limitRefusalMessage`, `pausedFailureMessage` and `durationInWords`.
- **Publish worker.**
  - Every failure before hand-off also releases the slot (`failUnsent`): cancelled, missed time, disconnected, reconnect needed, render failed or too slow. Failures after hand-off keep it.
  - "Missed its scheduled time" is measured from `slotAt` for scheduled groups.
  - A paused account fails the target with "Not sent: this account is paused (…) — retry in …".
  - A job that runs before its slot is moved back to the slot time.
  - `publish` is exported for tests.
- **Reconciler** also re-queues lost jobs for `SCHEDULED` targets with a due slot and no `scheduledFor`, i.e. pushed-back "post now" targets.
- **Retry** books `attempt + 1` before `prepareRetry`. It returns 409 with the limit message if the account is paused or has no slot within the hour, and releases the slot if the retry then loses a race. The job is queued at `slotAt`. Retries stay `PROCESSING` while waiting, so they can't be cancelled.
- **Cancel** releases each cancelled target's slot.
- **API:** each target has `sendAt`, the booked time of the current attempt.
- **Frontend (minimal).** The composer's results panel polls every 3 s while any target is `PROCESSING`. A mixed group reads `SCHEDULED`, which used to stop the polling. It polls every 30 s while a "post now" group still has a pushed-back target. History already shows these as Scheduled with a Cancel button.
- **Tests:** `routes/post-groups.limits.test.ts` runs the real route and worker against the dev database. The publish/render queues and n8n are stubbed so nothing is queued or sent. It covers:
  - a second post to the same Page getting `SCHEDULED` at +gap and queued then
  - the duplicate refusal
  - all-or-nothing with a paused account (`nextFreeAt` = pause end, nothing written for the other account)
  - cancel freeing the slot for the next post
  - retry refused while paused, then paced after attempt 1
  - the worker failing a paused account's post and freeing its slot
  - the worker moving an early job to its slot

  40/40 pass with both profiles. Not yet tested with a real post through n8n.

### 13.10.4 Step 4 as built (Sep 30, 2026)

Platform limit errors now pause accounts automatically.

- **`lib/limit-errors.ts`** holds the `classifyLimitError(raw, platform)` rules table from §13.7. It reads the same raw text as `platform-error.ts` (n8n's `400 - "{…}" (node: …)`, or the poller's `… failed (403): {…}`). First match wins:

  | Error | Pause | Scope |
  |---|---|---|
  | Meta `368` / "temporarily blocked" | 24 h (`ABUSE_BLOCK`) | account |
  | Instagram subcode `2207042` | rolling 24 h (`QUOTA`) | account |
  | Threads "publishing limit / quota" text | rolling 24 h (`QUOTA`) | account |
  | Meta codes `4/17/32/613/80001/80002` | 1 h (`RATE_LIMIT`) | account |
  | YouTube `quotaExceeded` | to Pacific midnight (`QUOTA`) | **app-wide `"*"`** |
  | YouTube `uploadLimitExceeded` | 24 h (`QUOTA`) | channel |
  | YouTube `rateLimitExceeded` | 1 h (`RATE_LIMIT`) | channel |
  | LinkedIn 429 | to UTC midnight (`QUOTA`) | account |
  | any other 429 | 1 h (`RATE_LIMIT`) | account |

  - The code match is anchored on a JSON `"code"` key, so `error_subcode: 4`, `code: 40`, and HTTP 400 don't match.
  - Threads doesn't document its over-the-limit error, so that rule is a guess.
  - `estimated_time_to_regain_access` isn't used: n8n doesn't pass response headers through yet (step 6).
- **`service/limit-pauses.ts`:**
  - `pauseForLimitError` classifies the error, works out the pause's end, calls `setCooldown` (never shortened), then `failWaitingTargets`.
  - Rolling pauses end when our oldest slot in the last 24 h leaves the window. They last at least 1 h, because posts made with other tools aren't counted; with no slots they last 24 h.
  - `failWaitingTargets` finds every `SCHEDULED` target for that account (every YouTube account for `"*"`, in every workspace) that is due before the pause ends. It removes the job, fails the target with the paused message, and releases the slot. Targets due after the pause, and ones already handed to n8n, are kept.
- **Wired into:**
  - `routes/webhooks.ts`: every FAILED callback, duplicates and late ones included. Errors here are logged, never turned into a 500.
  - `queue/video-status-worker.ts`: a status check that throws (e.g. `videos.list` spending YouTube's project quota) pauses, then rethrows so BullMQ's retry still applies.
- **History wording** (`platform-error.ts`): new rules for 368, which warns that retrying sooner makes the block longer; for Instagram `2207042`; and for YouTube's project quota, now separate from the channel's upload limit.
- **Tests:** `lib/limit-errors.test.ts` (7), plus 2 callback tests in `routes/post-groups.limits.test.ts`:
  - a real n8n-shaped 368 callback pauses the Page for 24 h. Its pushed-back post fails with the paused message and its slot is freed, a post scheduled 48 h out stays `SCHEDULED`, the sent post's slot still counts, and History shows the 368 wording.
  - a plain 500 pauses nothing.

  49/49 pass with both profiles.

### 13.10.5 Step 5 as built (Sep 30, 2026)

Users can now see the limits.

- **`GET /api/workspaces/:ws/posting-limits`** (`routes/posting-limits.ts`) returns, for each connected account on a platform we post to: `{ connectedAccountId, platform, unit: posts|calls, used, upcoming, cap, window, resetsAt, nextFreeAt, cooldown }`.
  - It uses `accountUsage` from step 2. Two connections of one Instagram account share one lookup.
  - `nextFreeAt` is for a one-cost post, so it's never later than what a real post would get.
- **`backend/src/app.ts`** now holds the HTTP app; `index.ts` only serves it and starts the workers. **`bun run openapi <file>`** (`scripts/openapi.ts`) writes the OpenAPI spec without starting the server or workers, which would otherwise pick up the shared dev queue's jobs. The frontend's `api-schema.d.ts` was regenerated from it with `bunx openapi-typescript <file> -o src/lib/api-schema.d.ts`.
- **Frontend `lib/posting-limits.ts`:** `usePostingLimits` (refetched every 60 s, and invalidated after posting, retry and cancel), `formatWhen` ("10:05" / "tomorrow 09:12" / "Fri 3 Oct, 09:12", in the browser's timezone), `windowLabel` and `pausedText`.
- **Dashboard:** each account card shows
  - "12 / 25 posts in the last 24 hours" (LinkedIn: calls, "today (resets at midnight UTC)"), with a bar that turns amber at 80 %
  - how many are queued, and "Next post can go out at 10:05" when that's more than a minute away
  - when paused: a **Paused** badge in place of Connected, and "Paused until tomorrow 14:05 — Meta flagged the posting as spam".
- **Composer:**
  - Paused accounts are disabled with the reason, unless the post is scheduled after the pause ends.
  - For "Post now", an account whose next free slot is more than an hour away is disabled with that time. The backend still decides; this only hides certain refusals.
  - The Timing step lists "Facebook · My Page goes out around 10:05, to keep a safe gap between its posts" for pushed-back accounts.
  - A 400 with `nextFreeAt` adds a **"Schedule for {time}"** button. It uses the latest of the refused accounts' times, rounded up to the minute, and switches to Schedule.
  - The success toast says how many accounts wait for a safe gap.
- **Post card (results panel and History):** a target booked later than asked shows "Waiting for its posting limit — goes out at 10:05". That covers pushed-back "post now" targets, retries and nudged schedules.
- **Tests:** 2 more in `routes/post-groups.limits.test.ts` for the endpoint (usage, queued count and `nextFreeAt` computed the same way as the limiter; a pause). 51/51 pass with both profiles. The frontend type-checks and builds.
- **Not checked in a browser yet.** A dev backend started from this branch would run its workers against the shared dev Redis.

### 13.11 Risks

- Meta publishes no Facebook post limit or spam threshold, so the Facebook numbers are guesses. Start strict and loosen them based on what we see.
- Our count can't see posts sent through other tools (Buffer, Meta Business Suite) on the same account. The step 6 live checks and the circuit breaker cover that.
- The YouTube project budget is shared by every user, so one heavy workspace could use it up for everyone. A per-workspace share of it may be needed once there are real users.

### 13.12 V2: pausing before a limit is hit (step 6, deferred Sep 30, 2026)

**Decision (Kushagra, Sep 30):** not in V1. Test the step 1-5 limiter with real posts first. Build this if History starts showing Meta throttling errors (codes 4 / 17 / 32 / 613 / 80001) once there are real users.

**What it adds.** Today the app only learns about an API limit when a post fails with it. Step 4 then pauses the account for a fixed time. Two sources would let it act earlier:

1. **Meta's usage headers.** Every Graph API response carries a usage meter in its headers: `X-App-Usage`, `X-Page-Usage` and `X-Business-Use-Case-Usage`. They give `call_count`, `total_time` and `total_cputime` as a percentage of the allowance, and `estimated_time_to_regain_access` in minutes once blocked. Example:
   ```
   X-Business-Use-Case-Usage: {"<page id>":[{"type":"pages","call_count":85,
     "total_time":30,"total_cputime":20,"estimated_time_to_regain_access":0}]}
   ```
   n8n reads only the response body today, so these are discarded.
2. **Live post-count endpoints.** `GET /<IG_ID>/content_publishing_limit` (Instagram) and `GET /{threads-user-id}/threads_publishing_limit` (Threads) return how much of the account's rolling 24 h post limit is used. That count includes posts made with other tools (Meta Business Suite, Buffer), which `dispatch_slots` can't see (§13.11).

**Plan.**
- **n8n:** in `facebook-poster`, `instagram-poster` and `threads-poster`, turn on the HTTP Request nodes' "Include Response Headers and Status" option, then add the highest usage figures to the callback. This is the §6 `usage` field, which was designed but never sent.
  - **This is the bulk of the work.** With headers included, a node's output changes from `$json` to `$json.body` (e.g. `$json.id` → `$json.body.id`). Every downstream expression in those three workflows must be updated and retested.
- **Backend:**
  - `n8nCallbackSchema` accepts an optional `usage`.
  - Any figure at or above ~80 % sets a short `RATE_LIMIT` cooldown (e.g. 30-60 min) through `setCooldown`. It does **not** fail waiting posts the way a hard error does; they just wait. That may need a softer cooldown kind than §13.9 decision 4's "fail".
  - A throttling error that arrives with `estimated_time_to_regain_access` pauses for exactly that long instead of step 4's 1 h guess (`lib/limit-errors.ts`).
- **Before publishing** to Instagram or Threads, when our own count for the account is above ~80 % of its cap, call the live endpoint from the publish worker. If the account is full, re-delay or fail the target the same way a pause does.
- **Pinterest:** use `x-ratelimit-remaining` / `x-ratelimit-reset` the same way once `pinterest-poster` is wired.

**What it doesn't do.** It would **not** have prevented the Sep 2026 block. That was Meta's code 368 spam check, which has no counter and no warning header. What guards against 368 is the pacing, caps, duplicate guard and cooldown from steps 1-4. This work only helps with API throttling, which grows with user count and posting volume.

## 14. Observability (Logs, Traces, Metrics) — Implementation Plan (Sep 30, 2026, planning only)

> **Status (Oct 1, 2026):** steps 1-5 built and checked end to end (§14.11.1-§14.11.5), including the n8n leg. Step 6: dashboards and alert rules built and checked locally (§14.11.6-§14.11.7); Grafana Cloud deferred by Kushagra (Oct 1), so production telemetry stays off until it's set up. Kushagra picked Grafana Cloud with OpenTelemetry over New Relic and CloudWatch. His decisions are in §14.10.

**Goal:** when a post fails or is slow, open one trace and follow the whole path: composer click → Hono route → Prisma → BullMQ job → n8n workflow → platform API → n8n callback → back in the backend. Every log line in that path links to the trace, and a dashboard shows publish health per platform without anyone opening a trace.

### 14.1 Why Grafana Cloud + OpenTelemetry

- **The backend runs on Bun.** Vendor APM agents (New Relic, Datadog) and OTel's `auto-instrumentations-node` rely on patching `require`/`node:http`. `Bun.serve` doesn't go through `node:http`, so auto HTTP spans never appear. What does work under Bun: the OTel `NodeSDK`, OTLP exporters, and instrumentations the library itself calls (Prisma, BullMQ, `@hono/otel`). Grafana speaks plain OTLP end to end, so it needs no agent.
- **Correlation comes built in.** Loki log → Tempo trace (derived field on `trace_id`), Tempo span → Loki logs, and RED metrics (rate, errors, duration) computed from spans.
- **The same setup works from laptop to production.** Local dev uses the `grafana/otel-lgtm` Docker image (Grafana :3000, OTLP gRPC :4317, OTLP HTTP :4318; dev-only, not for production). Production points the same OTLP env vars at Grafana Cloud. When the V2 K8s move happens, Grafana Alloy / k8s-monitoring Helm drops in with no app change.
- **No lock-in.** The app only emits OTLP. Switching vendor means changing an endpoint and a header.
- **Free tier (third-party figures, check grafana.com/pricing):** 10k active metric series, 50 GB logs, 50 GB traces per month, 14-day retention, 3 users. Enough for V1. The 10k series cap is why §14.6 bans high-cardinality labels.

### 14.2 What already exists

- Logs: 28 `console.log/warn/error` calls across routes, workers and services, plus `hono/logger` text lines (`app.ts`). None carry a request, post or job id in a structured way.
- `middleware/error-handler.ts` prints unhandled errors with `console.error`.
- One process runs the API and all workers (`index.ts`): `post-publish`, `media-render` and `video-status` queues and workers, plus three `setInterval` loops (schedule reconciler, render reconciler, media cleaner).
- n8n dispatch is one `fetch` in `service/n8n.ts`, and the result comes back later on `POST /api/webhooks/n8n-callback`. Nothing ties the two together except `post_id`.
- The frontend calls the API from the same origin (`lib/api.ts`, Vite proxy in dev, reverse proxy in prod).

### 14.3 Backend tracing (`backend/src/otel.ts`)

- **Bootstrap:** `otel.ts` starts `NodeSDK` with OTLP HTTP exporters for traces, metrics and logs, and a resource of `service.name=smposting-backend`, `service.version` (git sha), `deployment.environment`, `telemetry.sdk.runtime=bun`. It's the **first import in `index.ts`**, so it's loaded before `@prisma/client`. `app.ts` doesn't import it, so `bun run openapi` and `bun test` stay silent. Configuration uses only the standard `OTEL_*` env vars (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER`), so there's no new `env.ts` schema beyond an optional `OTEL_SERVICE_VERSION`.
- **HTTP:** `httpInstrumentationMiddleware` from `@hono/otel` is registered as the **first** `app.use` in `app.ts`, before CORS, CSRF and the logger, so every later middleware and log line runs inside the request span. Spans are renamed to the route template (`POST /api/workspaces/:workspaceId/post-groups`), never the raw path.
- **Redaction (must have):** `@hono/otel` records `url.full` including the query string. OAuth callbacks (`/api/auth/*/callback`, `/api/login/*`) carry `code` and `state` there, so a span processor strips query strings from `url.full` before export. Request/response headers are **not** captured (`cookie`, `x-callback-secret`). No request or response bodies ever go into spans or logs, because dispatch payloads contain decrypted platform tokens.
- **Prisma:** `PrismaInstrumentation` from `@prisma/instrumentation` (pin to 6.19.3, same as `@prisma/client`). Tracing is GA since 6.1, so no preview flag is needed. There's a known issue where `prisma:engine:db_query` spans lose their SQL text on some 6.x versions (prisma#27666). Acceptable: the `prisma:client:operation` span still names the model and action.
- **Outbound HTTP:** Bun's global `fetch` isn't auto-instrumented. A small `lib/traced-fetch.ts` wraps it in a CLIENT span and injects `traceparent` with `propagation.inject`. It's used by `service/n8n.ts` (dispatch) and the platform clients in `lib/*.ts` (OAuth token exchanges, video-status polls). S3 calls go through the AWS SDK and are left untraced in V1.
- **User context:** `requireAuth`/`requireWorkspace` set `enduser.id` and `smposting.workspace_id` on the active span. They're span attributes only, never metric labels (§14.6).
- **Errors:** `error-handler.ts` calls `span.recordException(err)` + `setStatus(ERROR)` and logs through the logger (§14.4).

### 14.4 Logs (`backend/src/lib/logger.ts`)

- **pino**, JSON. A `mixin` adds `trace_id`/`span_id` from `trace.getActiveSpan()` to every line.
- **Shipping:** logs go out through the OTel Logs SDK (OTLP → Loki), so no file tailing or agent is needed locally. Transports that run in a worker thread (`pino-opentelemetry-transport`) are avoided because the log context must stay in-process under Bun. Instead, a small in-process pino destination emits each record to the SDK `LoggerProvider` with its severity and the active context. Logs also stay on stdout, which K8s/Alloy will scrape later.
- **Replace all 28 `console.*` calls** with `logger.info/warn/error({ postId, jobId, platform, err }, "message")`. Fields become structured attributes, and messages stay short and fixed so they can be grouped.
- `hono/logger` is replaced by one pino line per request (method, route, status, duration), written from inside the request span.
- Loki is set up with a derived field on `trace_id` → Tempo, and Tempo's "logs for this span" → Loki `{service_name="smposting-backend"} | trace_id="…"`.

### 14.5 Async boundaries (the traces that matter most)

- **BullMQ:** one shared `BullMQOtel` from `bullmq-otel` (`{ tracerName: "smposting", enableMetrics: true }`) is passed as `telemetry` to all three `Queue`s and all three `Worker`s. The span that enqueues a job carries its context in the job, so the worker's `process` span is part of the same trace as the create request.
  - **Delayed jobs start a new trace with a link, not a parent (§14.10 decision 4).** A scheduled post, or a "post now" target the limiter pushed back, runs minutes to days after the request that queued it. As one trace, its duration would be the wait, not the work, and it would bury the traces that are really slow. So any job added with `delay > 0` is enqueued under `ROOT_CONTEXT` (so `bullmq-otel` starts a new trace in the worker), and the producer's `traceparent` goes in the job data (`traceLink`). The worker adds it as a span link (`span.addLink`), which Tempo shows as a clickable jump back to the create request. Jobs with no delay keep the normal parent. The jobs are `enqueuePublish` with `runAt`, the render re-checks, and the deadline and video-status jobs (they're delayed too).
- **Reconcilers and cleaner:** each `setInterval` tick starts its own root span (`reconcile schedules`, `reconcile renders`, `clean media`) so their Prisma queries aren't orphans.
- **n8n (native OTel, preview since n8n 2.19):**
  - `traced-fetch` sends `traceparent` on the dispatch webhook. n8n makes its `workflow.execute` span a child of it, with a `node.execute` span per node.
  - n8n injects `traceparent` into outbound HTTP Request node calls (`N8N_OTEL_TRACES_INJECT_OUTBOUND`, default on). So the callback node's `POST /api/webhooks/n8n-callback` joins the **same trace**, and `@hono/otel` picks up the incoming header.
  - Compose env for the `n8n` service: `N8N_OTEL_ENABLED=true`, `N8N_OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318`, `N8N_OTEL_EXPORTER_SERVICE_NAME=smposting-n8n`, `N8N_OTEL_TRACES_PRODUCTION_ONLY=true`. The `n8n` image is currently unpinned (`docker.n8n.io/n8nio/n8n`); step 3 pins a version of 2.19 or later.
  - When n8n moves to queue mode (V2), workers need a build with the traceparent persistence fix (n8n PR #36757). Otherwise worker spans land on a separate trace.
- **Video-status poller:** the poll job is enqueued from inside the callback span, so the poll attempts join the same trace too.

For a "post now" target the result is one trace that reads: `POST post-groups` → `publish` job → `POST n8n/webhook/facebook-poster` → `workflow.execute facebook-poster` → Graph API node → `POST n8n-callback`. Video-status polls (delayed) and scheduled sends are separate traces linked back to it.

### 14.6 Metrics

**Label rule:** labels only from small fixed sets: `platform`, `media_type`, `outcome`, `reason`, `queue`, `route`, `status_class`. **Never** `workspace_id`, `user_id`, `post_id` or `account_id`. Those go in spans and logs. This keeps us well under 10k series.

- **HTTP:** request count and duration per route come from `@hono/otel` metrics.
- **BullMQ:** completed/failed/duration per queue come from `bullmq-otel` `enableMetrics`. Queue depth is an observable gauge that calls `getJobCounts()` on each queue every 30 s (waiting, delayed, active, failed).
- **Business metrics** (`lib/metrics.ts`):
  - `smposting.posts.dispatched` {platform, media_type}
  - `smposting.posts.completed` {platform, media_type, outcome=published|failed|cancelled}
  - `smposting.posts.publish_duration` histogram, from send to final status {platform, media_type}
  - `smposting.n8n.dispatch.duration` {platform, status_class}
  - `smposting.n8n.callback_deadline_hits` {platform}. A post where n8n never called back.
  - `smposting.limits.pauses` {platform, reason} from `limit-pauses.ts`
  - `smposting.limits.slot_refusals` {platform}. A target refused because no posting slot was free.
  - `smposting.render.duration` {kind=image|video, outcome}
  - `smposting.media.uploads` {kind, outcome}
- **Runtime:** process memory and event-loop lag from `@opentelemetry/host-metrics` if it works under Bun; otherwise skip it.

### 14.7 Frontend (Grafana Faro)

- `@grafana/faro-web-sdk` + `@grafana/faro-web-tracing`, initialized in `main.tsx` **only when `VITE_FARO_URL` is set**. Captures errors, console errors, Web Vitals, sessions and fetch spans.
- **Trace propagation:** the API is same-origin, so `traceparent` goes on `/api` calls by default and the backend `@hono/otel` span becomes a child of the browser's fetch span. If `VITE_API_URL` ever points at another origin, add it to `propagateTraceHeaderCorsUrls` **and** allow `traceparent`/`tracestate` in `middleware/cors.ts`.
- **Routes:** Faro's React Router integration targets v6-style routers, and we're on `react-router` 8, so skip `@grafana/faro-react`'s router option. A small `useLocation` effect in `layout.tsx` calls `faro.api.setView({ name: <route pattern> })`.
- **User:** after `/api/me` succeeds, `faro.api.setUser({ id })`. Id only; no email or name (PII).
- **Business events:** `faro.api.pushEvent` for composer submit, upload failure and crop-dialog save. These show the path the user took before a failure.
- **Local:** `otel-lgtm` has no Faro receiver. Frontend telemetry is off locally by default. To test it, run the optional `alloy` compose service with `faro.receiver` forwarding to `otel-lgtm` (§14.10 Q3).

### 14.8 Dashboards and alerts

- **Dashboards** live as JSON in `observability/dashboards/`, imported into Grafana Cloud (and into local Grafana by hand).
  1. **Publishing health:** published/failed per platform, failure rate, p50/p95 send-to-published, callback-deadline hits, limit pauses by reason, slot refusals.
  2. **API:** RED per route, 5xx list, slowest Prisma operations (from span metrics).
  3. **Queues:** depth per queue and state, job duration, failed jobs, reconciler re-queues.
  4. **Frontend:** Web Vitals, JS errors, sessions (Faro's built-in Frontend Observability app in Grafana Cloud covers most of this).
- **Alerts** (Grafana Cloud alerting → email to start):
  - failure rate for one platform > 20 % over 30 min (min 5 posts)
  - any callback-deadline hit
  - `post-publish` failed-job count rising
  - API 5xx rate > 2 % over 10 min
  - a limit pause with reason `SPAM` (Meta 368)

### 14.9 Production wiring

- Grafana Cloud stack → OTLP endpoint + instance id + API token (`MetricsPublisher`/`LogsPublisher`/`TracesPublisher` scopes). The backend and n8n get `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic …`.
- The token is a secret. Store it in AWS Secrets Manager and resolve it at deploy time (see the `CLAUDE.md` secret rules). It never goes in `.env` in git or `docker-compose.yml`. For n8n use `N8N_OTEL_EXPORTER_OTLP_HEADERS_FILE`.
- The Faro collector URL is public by design (it's shipped in the browser bundle), so it's a plain `VITE_FARO_URL` build var.
- Sampling: `parentbased_always_on` (100 %) while volume is low. Revisit if traces near 50 GB/month, e.g. drop to 20 % and keep 100 % of errors with tail sampling in Alloy.

### 14.10 Decisions (Kushagra, Sep 30)

1. **Frontend Faro in the first build:** yes, as step 5. It's cheap, and it's how we'd see composer errors users never report.
2. **n8n node spans:** on (`N8N_OTEL_TRACES_INCLUDE_NODE_SPANS=true`). It shows exactly which Graph API node failed. Turn it off if trace volume grows.
3. **Local Faro testing:** Faro off locally, with an optional `alloy` compose profile (`docker compose --profile faro up`).
4. **Scheduled-post traces:** link, not parent. Each delayed send starts its own short trace that links back to the create request (§14.5). A parent trace would last as long as the wait, so its duration would be wrong and it would crowd out the traces that are really slow. Seeing the full journey costs one click on the link. (Changed from "parent" on Sep 30.)

### 14.11 Build order

1. **Spike + bootstrap.** Add `otel-lgtm` to `backend/docker-compose.yml`. Write `otel.ts` with the NodeSDK, `@hono/otel` and Prisma instrumentation, plus the query-string redaction. **Exit check:** in local Grafana, a `GET /api/workspaces/:workspaceId/post-groups` trace shows `prisma:client:operation` spans nested under the Hono span. If context propagation breaks under Bun (AsyncLocalStorage), stop and rethink before going further.
2. **Logs.** `lib/logger.ts` (pino + trace mixin + OTLP bridge). Replace the 28 `console.*` calls, `hono/logger` and the error handler's `console.error`. Set up the Loki ↔ Tempo links. **Exit check:** clicking a log line's trace id opens its trace.
3. **Async boundaries.** `bullmq-otel` on all queues and workers, root spans for the three interval loops, `lib/traced-fetch.ts` for the n8n dispatch and platform calls, n8n `N8N_OTEL_*` env + pinned image. **Exit check:** one real "post now" Facebook post shows create → job → n8n workflow → callback in one trace, and a post scheduled a few minutes ahead gets its own trace whose link opens the create request.
4. **Metrics.** `lib/metrics.ts` business metrics, BullMQ metrics, queue-depth gauges, host metrics if they work.
5. **Frontend.** Faro init, `setView` on route change, `setUser`, business events. **Exit check:** a composer submit's trace starts in the browser.
6. **Dashboards, alerts and Grafana Cloud.** Commit the dashboard JSON, create the alerts, add the Secrets Manager wiring and production env.

New dependencies: backend `@opentelemetry/api`, `@opentelemetry/sdk-node`, `@opentelemetry/exporter-{trace,metrics,logs}-otlp-http`, `@opentelemetry/sdk-logs`, `@hono/otel`, `@prisma/instrumentation@6.19.3`, `bullmq-otel`, `pino`. Frontend `@grafana/faro-web-sdk`, `@grafana/faro-web-tracing`.

### 14.11.1 Step 1 as built (Oct 1, 2026)

- **`backend/src/otel.ts`:** `NodeSDK` (0.222) with OTLP HTTP trace and metric exporters (metrics every 30 s), `PrismaInstrumentation`, and a resource of `service.name=smposting-backend`, `deployment.environment.name`, `process.runtime.name=bun`. It only starts when `OTEL_EXPORTER_OTLP_ENDPOINT` is set and `OTEL_SDK_DISABLED` isn't `true`, and it flushes on SIGTERM/SIGINT. Imported first in `index.ts`; `app.ts` doesn't import it, so `bun test` and `bun run openapi` export nothing.
- **Two span processors:**
  - `RedactUrlProcessor` strips the query string from `url.full` when the span starts.
  - `ClientErrorStatusProcessor`: `@hono/otel` marks a span ERROR whenever the handler threw, which includes every `HTTPException`. So a 401 from `/api/me` would count as a failure. This processor hands the exporter a copy of SERVER spans with a 4xx status and the status cleared. 5xx stays ERROR.
- **`app.ts`:** `httpInstrumentationMiddleware()` (`@hono/otel` 1.2) is the first `app.use`. No headers are captured. Span names and the `http.route` label use the Hono route pattern.
- **`middleware/auth.ts`:** `enduser.id` and `smposting.workspace_id` are set on the request span.
- **`docker-compose.yml`:** `otel-lgtm` pinned to `grafana/otel-lgtm:0.11.10` (Grafana 12.1, Tempo 2.8, Loki 3.5, Prometheus 3.5). Grafana is on host port **3001** (3000 is often taken), login admin/admin. No volume, so local telemetry resets with the container. The image is 1.84 GB.
- **`.env.example`:** `OTEL_EXPORTER_OTLP_ENDPOINT` (empty = off) and `OTEL_RESOURCE_ATTRIBUTES`.
- **Spike result under Bun 1.3.13 (exit check passed):** a `POST /api/webhooks/n8n-callback?code=…&state=…` sent with a fixed `traceparent` produced:
  - a Hono SERVER span whose parent is the incoming span id, so an incoming trace is continued. This is what n8n's callback will rely on.
  - a `url.full` with the query string removed.
  - Prisma spans (`prisma:client:operation` → `prisma:engine:db_query` → `prisma:engine:js:query:sql`) nested under the Hono span. The SQL text is present (prisma#27666 doesn't hit us).
  - on a `GET /api/me` 401 span, the status UNSET.
  - `http_server_request_duration_seconds` in Prometheus labelled by `http_route` and `http_response_status_code`.
  - `bun test`: 51/51.
- **Not yet:** the reconcilers and media cleaner run Prisma outside any request, so their queries show up as root `prisma:client:operation` traces every tick. Step 3 wraps each tick in its own span.

### 14.11.2 Step 2 as built (Oct 1, 2026)

- **`backend/src/lib/logger.ts`:** pino 10, `base: undefined`, `LOG_LEVEL` (default `info`).
  - A `mixin` adds `trace_id`/`span_id` from the active span to every line.
  - Output goes through a custom in-process destination, not a pino transport, because transports run in a worker thread and lose the caller's trace context. Each line goes:
    - to stdout: pino-pretty in dev (trace ids hidden), raw JSON in production.
    - to the OTel Logs SDK, using `context.active()` so Loki gets the trace id natively. Fields become attributes (objects JSON-encoded). `err` maps to `exception.type` / `exception.message` / `exception.stacktrace`.
  - The OTel logger is looked up per line, so a logger created before `otel.ts` starts isn't stuck as a no-op.
- **`otel.ts`:** adds a `BatchLogRecordProcessor` with the OTLP HTTP log exporter.
- **`middleware/request-log.ts`:** replaces `hono/logger`. One `request` line per request with `method`, `route` (Hono pattern, not the raw path), `status` and `durationMs`. It logs at `error` for 5xx. It's registered right after `@hono/otel`, so it's inside the request span.
- **`error-handler.ts`:** `logger.error({ err }, "unhandled error")`.
- **Every `console.*` call replaced** (all but `lib/env.ts`, which runs before anything else and exits):
  - `index.ts`, the five OAuth callback routes (`{ platform, err }`), `login.ts` (message only, never the code/state/id_token, as before), `media.ts`, `post-groups.ts` and `webhooks.ts` routes;
  - the publish, render and video-status workers;
  - `service/media.ts` and `service/limit-pauses.ts`, whose pause line now carries `platform`, `platformAccountId`, `until`, `reason` and `failedWaiting` as fields.
  - Messages are fixed strings; ids moved into fields.
- **Checked against local otel-lgtm:**
  - The `request` line for a `POST /api/webhooks/n8n-callback` sent with a fixed `traceparent` reached Loki with that trace id and span id, and `route`/`status`/`method` as structured metadata.
  - A logged `Error` arrived with `exception.*` attributes.
  - The bundled Grafana already provisions Loki `trace_id` → Tempo and Tempo → Loki links. In Grafana Cloud these must be set up by hand (step 6).
  - `bun test`: 51/51. `tsc` clean.
- **Known gap:** OAuth helper errors (`lib/facebook.ts` etc.) include the platform's error response body in `err.message`. It was already printed that way. They're error bodies, not tokens, but it's worth a look before production.

### 14.11.3 Step 3 as built (Oct 1, 2026)

- **`queue/telemetry.ts`:**
  - One `BullMQOtel` (`bullmq-otel` 2.0, `enableMetrics: true`) passed as `telemetry` to all three `Queue`s and `Worker`s.
  - `laterJob()` for jobs that run later: it sets BullMQ's job option `telemetry.omitContext` (so the worker's `process` span starts a new trace) and puts the caller's `traceparent` in `job.data.traceLink`.
  - `linkToProducer(job.data)`, called first in the publish and video-status processors, adds it as a span link.
  - Where each job lands:
    - **Delayed `publish` jobs** (schedules and limiter push-backs): new trace + link.
    - **Deadline jobs:** always new trace + link.
    - **Video-status polls:** new trace + link, since their retries run up to ~33 min.
    - **Immediate publishes and renders:** keep the parent.
  - A job that starts immediately and is later re-delayed (render wait, pacing) keeps its parent, because BullMQ reuses the job's stored context. Acceptable for now.
- **`lib/tracing.ts`:**
  - `withRootSpan(name, fn)` gives the schedule reconciler, render reconciler and media cleaner one root span per tick (`reconcile schedules`, `reconcile renders`, `clean media`).
  - `tracedFetch(url, init, { propagate })` is a CLIENT span per call. `url.full` never includes the query string (Graph API URLs carry `access_token`).
  - `traceparent` is only sent with `propagate: true`, which is set only for the n8n dispatch in `service/n8n.ts`. Platform APIs get no trace headers. All 17 `fetch` calls (`service/n8n.ts`, `lib/{facebook,instagram,threads,linkedin,youtube,google-login}.ts`) go through it.
- **`docker-compose.yml` n8n:** image pinned to `docker.n8n.io/n8nio/n8n:2.41.4` (the `stable` tag on Oct 1). Added `N8N_OTEL_ENABLED=true`, `N8N_OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318`, `N8N_OTEL_EXPORTER_SERVICE_NAME=smposting-n8n`.
  - **The running container is still 2.13.4.** Upgrading means recreating it on the external `n8n_data` volume, and n8n runs its DB migrations on first start. Back up the volume first.
- **Checked** with a throwaway `otel-spike` queue, using the same helpers against local Redis and otel-lgtm:
  - An immediate job's `add` → `process` → `complete` spans sat in the request's trace.
  - A delayed job's `process` span had no parent and a link to the request's trace.
  - `tracedFetch` sent `traceparent` only with `propagate`.
  - `url.full` came through with the query string stripped.
  - `bun test` 51/51, `tsc` clean.
- **n8n leg checked (Oct 1, exit check passed):**
  - The running n8n was upgraded 2.13.4 → 2.41.4 after backing up `n8n_data` (187 MB tarball incl. `database.sqlite` and `config`). All posters stayed published.
  - A real Facebook "post now" produced one trace (`d1b81c33…`, 341 spans) running from the browser through n8n and back:
    - `smposting-frontend` `POST …/post-groups`
    - → backend `POST /api/workspaces/:workspaceId/post-groups` with Prisma spans
    - → BullMQ `post-publish` add → process
    - → `POST localhost:5678` (`/webhook/facebook-poster`)
    - → `smposting-n8n` `workflow.execute facebook-poster` (3.8 s) with one `node.execute` per node. The Graph API HTTP node took 3.5 s.
    - → n8n's callback HTTP node → backend `POST /api/webhooks/n8n-callback` (204).
  - The deadline job was added in the same trace. Its run will be a separate linked trace, as designed.
  - Both backend `request` log lines (201 create, 204 callback) carry the trace id in Loki.

### 14.11.4 Step 4 as built (Oct 1, 2026)

- **`lib/metrics.ts`** (all labels from fixed sets; Prometheus names shown):
  - `smposting_posts_dispatched_total` {platform, media_type}: after a successful n8n hand-off (publish worker).
  - `smposting_posts_completed_total` {platform, media_type, outcome=published|failed|cancelled}: in `transitionTarget` (`service/post-groups.ts`), which now also selects `mediaType` and the account's platform. A late SUCCESS after a deadline FAILED counts once as each.
  - `smposting_posts_deadline_hits_total` {platform}: only when the deadline job actually failed the target.
  - `smposting_n8n_dispatch_duration_seconds` {workflow}: around the dispatch call in `service/n8n.ts`. `workflow` is the webhook path, e.g. `facebook-poster`.
  - `smposting_limits_pauses_total` {platform, reason}: in `pauseForLimitError`. `reason` is the `CooldownReason`.
  - `smposting_limits_refusals_total` {platform, reason=duplicate|no_slot|paused}: in `refusalError` (create and retry refusals).
  - `smposting_render_duration_seconds` {kind=image|video, outcome=ready|failed}: the render worker's work moved into `renderRendition`, timed from after the no-op checks.
  - `smposting_media_uploads_total` {kind, outcome=ready|rejected}: at upload complete and in `reject`.
- **`queue/telemetry.ts`:** observable gauge `smposting_queue_jobs` {queue, state=waiting|delayed|active|failed}, read with `getJobCounts` at each 30 s export, for the three queues. BullMQ's own `bullmq_jobs_completed_total`, `bullmq_job_duration_milliseconds` and friends come from `enableMetrics`.
- **Dropped for now:**
  - Send → published duration (§14.6): `posts` has no dispatch timestamp, so it needs a migration. Traces already show it per post.
  - Host/runtime metrics: not tried under Bun.
- **Checked:** a 45 s run of the backend exported all 12 `smposting_queue_jobs` series and the BullMQ and HTTP metrics to local Prometheus. The business counters only appear once their event happens; with no real posts in the test they're covered by `tsc` only. `bun test` 51/51.

### 14.11.5 Step 5 as built (Oct 1, 2026)

- **`frontend/src/lib/telemetry.ts`:** `@grafana/faro-web-sdk` + `@grafana/faro-web-tracing` 2.12, started from `main.tsx` **only when `VITE_FARO_URL` is set**.
  - The SDK is loaded with a dynamic `import()`. Unset, Vite drops it entirely (one 589 kB bundle, as before). Set, it's two lazy chunks of 84 kB and 116 kB.
  - `getWebInstrumentations()` + `TracingInstrumentation`. The API is same-origin, so fetches carry `traceparent` with no CORS changes.
  - `trackView`, `setTelemetryUser` and `trackEvent` are no-ops when off. A view or user set before the SDK finishes loading is applied once it has.
- **`App.tsx`:** `useTelemetryContext()` sets the Faro view on every route change, with UUID path segments replaced by `:id` (e.g. `/w/:id/compose`), and sets the user id (id only) from `/api/me`.
- **Events** (string attributes only):
  - `post_group_created` {kind, targets, scheduled} and `post_group_create_failed` {reason=targets_refused|error} in the composer;
  - `media_upload_failed` {kind} in the media picker;
  - `media_fit_applied` {mode} in the crop dialog.
- **Local receiver (§14.10 decision 3):** `alloy` compose service under the `faro` profile (`grafana/alloy:v1.20.1`, port 12347, config `backend/alloy/faro.alloy`). Vite proxies `/faro/*` to it, so locally `VITE_FARO_URL=/faro/collect`. The app is opened on the ngrok domain, and an HTTPS public page calling `http://localhost` directly would hit CORS and Chrome's local-network blocking. `telemetry.ts` resolves a relative URL against the page so Faro still recognizes (and doesn't trace) its own collector calls. `faro.receiver` → logs through `otelcol.receiver.loki` and a transform setting `service.name=smposting-frontend` → OTLP to otel-lgtm; traces straight to OTLP. CORS allows `http://localhost:5173`.
- **`frontend/.env.example`:** `VITE_FARO_URL`, `VITE_APP_VERSION`.
- **Checked:**
  - `tsc -b` and `vite build` pass, with and without `VITE_FARO_URL`.
  - Alloy started cleanly.
  - A Faro-format event posted to `/collect` reached Loki as `service_name="smposting-frontend"` with `event_name` and `view_name`.
- **Browser check (Oct 1, Firefox):** sessions, view changes, resource timings, Web Vitals and the user id reached Loki. But no browser traces, and backend request spans had no browser parent.
  - **Cause:** `openapi-fetch`'s `createClient` keeps the `globalThis.fetch` that existed when `lib/api.ts` loaded. Faro's fetch instrumentation replaces `fetch` later, so every API call bypassed it.
  - **Fix:** `lib/api.ts` passes `fetch: (request) => globalThis.fetch(request)`. A script that patches `fetch` after creating the client confirmed the default client ignored the patch and the fixed one used it.
  - Confirmed after the fix (Oct 1): API requests carry `traceparent`, and Tempo shows `smposting-frontend` traces. **Step 5 exit check passed.**
  - S3 uploads use XHR to another origin, so Faro traces them without adding `traceparent`, which would break the presigned upload.

### 14.11.6 Step 6, part 1: dashboards (Oct 1, 2026)

- **`observability/dashboards/*.json`**, four dashboards with uids `smposting-publishing`, `-api`, `-queues`, `-frontend`, cross-linked by the `smposting` tag:
  - **Publishing:** stat tiles (published, failed, failure rate, no-callback deadline hits, accounts paused, limiter refusals over the range), published and failed per platform (stacked bars), n8n accept time p95 per workflow, refusals by platform and reason, and backend WARN/ERROR logs linked to traces.
  - **API:** req/s, 5xx share, p95, in-flight; requests by status class; p50/p95/p99; a per-route table (req/s, p95, 5xx share); a Tempo table of requests over 500 ms.
  - **Queues and media:** publish waiting/scheduled, renders waiting, failed jobs kept; waiting and delayed by queue; BullMQ job duration p95; jobs finished; render p95 by kind; uploads by outcome.
  - **Frontend** (Loki/Faro): sessions, JS errors, Web Vitals p75 (LCP, INP, CLS, TTFB, with Google's good/poor thresholds), errors over time, composer outcomes, page views, browser error logs, a Tempo table of browser calls over 1 s.
- **Portable:**
  - Data sources are dashboard variables (`prometheus`, `loki`, `tempo`) plus an `env` variable on `deployment_environment_name`, so the same files import into Grafana Cloud.
  - Backend HTTP panels filter on `job="smposting-backend"`, because `@hono/otel`'s metrics carry no `service_name` label.
- **Colours:** each platform keeps a fixed colour in every panel (blue Facebook, orange Instagram, aqua Threads, yellow LinkedIn, magenta YouTube; dark-surface reference palette, validator passed). Red is used only for failures and errors. One y-axis per panel.
- **`observability/import-dashboards.sh`:** creates an "smPosting" folder and overwrites the dashboards in it. Local by default (`admin:admin` on :3001); Grafana Cloud with `GRAFANA_URL` and `GRAFANA_TOKEN` (service account).
- **`lib/metrics.ts` seeds counters at 0** for every valid label set (the 18 platform/media pairs from `MEDIA_TYPES`, refusal reasons, upload kinds), about 85 series. Without it, a series' first event is invisible to `increase()`, so a platform that rarely posts would read 0.
- **Checked:** all four imported into local Grafana. Every panel query was run against the real data sources: none errored. The empty ones only need events that haven't happened yet (no 5xx, renders, refusals, browser errors; Firefox reports no LCP/INP/CLS). The seeded series show up (12 per platform, 6 for YouTube).
- **Next (part 2):** alert rules, then Grafana Cloud.

### 14.11.7 Step 6, part 2: alert rules (Oct 1, 2026)

- **`observability/alerts/rules.json`:** Grafana-managed rule group `smposting` (1-minute evaluation), five rules. No data counts as OK (no posts or traffic isn't a problem). Each rule links to the dashboard panel that shows it and sends straight to the `smposting-email` contact point (`notification_settings`), so the notification policy tree is untouched.

  | Rule | Fires when | Severity |
  |---|---|---|
  | Platform failure rate above 20% | per platform, failed ÷ (published + failed) > 0.2 over 30 min, with at least 5 finished | warning |
  | Post got no result back from n8n | any callback-deadline hit in 15 min, per platform | critical |
  | Publish job crashed | any `"publish job crashed"` log line in 15 min (Loki) | critical |
  | API server errors above 2% | 5xx share > 2% over 10 min, with at least 20 requests | warning |
  | Meta spam block (code 368) | any `ABUSE_BLOCK` pause in 15 min, per platform | critical |

  - The crash rule is log-based on purpose: BullMQ's failed-job counter only appears at the first failure, which `increase()` can't see.
  - `lib/metrics.ts` now also seeds `smposting_limits_pauses_total` at 0 for every platform × `CooldownReason`, so the first spam block is seen.
- **`observability/import-alerts.sh`:**
  - Creates the folder.
  - Creates the email contact point from `ALERT_EMAIL` (first run only; no address in git).
  - Fills in the `${PROMETHEUS_UID}`/`${LOKI_UID}` placeholders (local defaults `prometheus`/`loki`; Grafana Cloud's are set by env).
  - Replaces the rule group in one `PUT` with `X-Disable-Provenance`, so the rules stay editable in the UI.
- **Checked locally:** all five loaded and evaluated with health `ok`, state inactive. `/api/v1/eval` on the deadline rule returned one series per platform at 0, so each platform alerts separately.
  - **Local otel-lgtm has no SMTP**, so firing rules there show in Alerting but send no email. Grafana Cloud sends email out of the box.
- **Grafana Cloud: deferred (Kushagra, Oct 1).** Everything runs against local otel-lgtm for now. Nothing in the app needs to change when it's picked up:
  1. Create a stack and an access policy token (metrics/logs/traces write).
  2. Store the token in AWS Secrets Manager and resolve it at runtime into `OTEL_EXPORTER_OTLP_HEADERS` (and n8n's `N8N_OTEL_EXPORTER_OTLP_HEADERS_FILE`).
  3. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the stack's OTLP endpoint, and `VITE_FARO_URL` to a Frontend Observability app's collector URL.
  4. Run `import-dashboards.sh` and `import-alerts.sh` with `GRAFANA_URL`/`GRAFANA_TOKEN` and Cloud's data-source uids.
  5. Set up the Loki ↔ Tempo trace links by hand.
  6. Fire a test alert to confirm email delivery.

### 14.11.8 Service-level observability (Dec 24, 2026)

Until now production only saw the backend's side: n8n tracing was on in dev but missing from `deploy/docker-compose.prod.yml`, and the Postgres, Redis, n8n and Caddy logs stayed on the server.

- **Grafana Alloy** (`infra/alloy/config.alloy`, `alloy` service in the production compose file) ships every container's logs and n8n's traces to Grafana Cloud. The backend still exports directly, so an Alloy failure doesn't touch its telemetry.
  - Logs are read from Docker's json-file logs through a read-only mount, not the Docker socket. The `labels` logging option writes the compose service name into each line. The mounted folder also holds each container's config, environment values included, so treat the Alloy container as trusted.
  - Log lines arrive as `service_name="smposting-<service>"` with `severity_text`, like the backend's own. The backend's logger lines are dropped here (it already sends them); its crashes and stray console output are kept.
  - Tokens, secrets, OAuth `code`/`state`, URL passwords and Postgres row values are redacted from logs, and tokens and secrets from n8n spans. This is pattern matching: a secret in an unfamiliar format, or a caption quoted in an error, can still get through.
  - Limits: 300 MB memory, half a CPU. Measured about 73 MB while reading 60,000 lines.
  - `deploy.sh` copies the OTLP endpoint and header from `backend.env` to `alloy.env`, so there is no extra token to manage.
- **n8n** logs JSON in production (`N8N_LOG_FORMAT=json`), so its lines carry a level.
- **Backend:** Redis and BullMQ connection errors go through the logger (`lib/redis-errors.ts`, one line per client and error every 30 s), and direct Redis commands get a span with the command name only, never the key (`lib/redis.ts`).
- **`GET /health/ready`** checks Postgres, Redis and n8n, and answers 503 naming the one that's down. `/health` stays a pure liveness check.
- **Dashboard and alert:** a Services section on the Production dashboard, and "Service logs stopped reaching Grafana". Load both only after the deploy, or the alert fires straight away.

### 14.12 Risks

- **OTel under Bun is not officially supported.** The SDK and the library-driven instrumentations work, per several 2026 guides, but that's community experience, not a guarantee. Step 1 is a spike for this reason.
- **n8n OTel is preview.** Env names or behaviour may change between n8n versions, so pin the image.
- **Prisma SQL text** may be missing from engine spans on 6.19 (prisma#27666).
- **Secrets in telemetry.** The biggest real risk is leaking an OAuth `code`, an access token or `x-callback-secret` into Grafana. The rules in §14.3 (no bodies, no headers, stripped query strings) and a review of the first exported spans in step 1 guard against it.
- **Free-tier limits.** A wrong label (e.g. `post_id`) can blow the 10k series cap in a day. §14.6's label rule is enforced in review.

## 15. Video Streaming Relay (S3 → LinkedIn / YouTube) — Implementation Plan (Sep 30, 2026, planning only)

Turns §3's "Streaming-Relay Decision" into build steps now that S3 exists (§11). Scope: the **video** branches of `linkedin-poster.json` and `youtube-poster.json`. Images and the Meta platforms (which fetch the presigned URL themselves) are unchanged.

### 15.1 What happens today (checked Sep 30)

- The backend signs a 6 h presigned GET per target at dispatch (`mediaUrlsForDispatch`, `service/media.ts`) and sends it in `media_urls`, same field as the old public URLs. No workflow changed for S3.
- **S3 multipart ≠ LinkedIn multipart.** The browser uploads videos to S3 in 16 MiB parts (`partSizeFor`, `lib/media-files.ts`), but after `CompleteMultipartUpload` S3 stores **one object**. n8n sees one file. The two part schemes are unrelated.
- `linkedin-poster`: `LI Probe Video Size` (ranged GET `bytes=0-0`, reads the total from `Content-Range`) → `LI Init Video Upload` returns `uploadInstructions[]` (4,194,304-byte ranges) ∥ `LI Download Video` pulls the **whole** file into n8n binary storage → `Split Video Into Parts` loads the **whole** buffer into memory (`getBinaryDataBuffer`) and slices it → one PUT per part → `Collect Video Part ETags` → finalize. Works, but a 1 GB video (`MAX_VIDEO_BYTES`) means 1 GB on n8n disk **and** in the Code node's heap.
- `youtube-poster`: `Download Video` (whole file) ∥ `Initiate Resumable Upload` → one PUT of the whole binary. Total time ≈ download + upload, and any failure restarts from byte 0.

### 15.2 Design: chunked relay instead of a pipe

§3 planned a true pipe (`sourceRes.pipe(putReq)` over raw `http`/`https`). **Proposed change:** relay in bounded chunks instead. Per chunk, one ranged S3 GET into a Buffer, then one PUT of that Buffer.

- Memory is bounded by chunk size (4 MiB LinkedIn, 8-32 MiB YouTube). That's the goal of the pipe version, with much less code.
- Every chunk is a separate request, so **retry per chunk** comes for free. A pipe can't retry mid-stream.
- Content-Length is always known, so there's no chunked-transfer-encoding problem.
- If `this.helpers.httpRequest` works for binary bodies inside the Code node (step 0), there's no `NODE_FUNCTION_ALLOW_BUILTIN` and no hand-written redirect loop (the helper follows redirects).
- Cost vs a pipe: within one chunk, download and upload don't overlap. Fix by **prefetching chunk N+1 while chunk N uploads** (≤ 2 chunks in memory). For LinkedIn, parallel part uploads matter more (see 15.4).

The node outputs **JSON only** (part ETags / video id). No binary goes into the execution record, so `N8N_DEFAULT_BINARY_DATA_MODE=filesystem` stops mattering for these branches.

### 15.3 Backend changes (small)

- Add `media_size_bytes` (and `media_content_type`) to the LinkedIn and YouTube dispatch payloads (`service/n8n.ts`). The value comes from `MediaAsset.sizeBytes`, or `MediaRendition.sizeBytes` when a rendition is used. The workflow then skips the size probe. Keep the probe as a fallback for legacy URL posts and null rendition sizes.
- Nothing else: presigned GET URLs already accept `Range` (proven by the `bytes=0-0` probe), and the 6 h TTL covers a 1 GB upload.

### 15.4 LinkedIn (`linkedin-poster.json`)

New video branch: `Route by Media Type` → `LI Init Video Upload` (size from payload, probe fallback) → **`LI Relay Video Parts`** (Code) → `LI Finalize Video Upload` → wait → publish.

`LI Relay Video Parts`:
- For each `uploadInstructions[i]`: GET `media_urls[0]` with `Range: bytes=firstByte-lastByte`. Require `206` and a body length of exactly `lastByte-firstByte+1`. Then PUT to `uploadUrl` with `Authorization`, `Content-Type`, and full-response mode to read the `ETag`.
- Run parts through a concurrency pool (a constant, 1 to start; see 15.8 #3), then emit `uploadedPartIds` **in part order**.
- Per-part retry: 3 attempts with backoff on network errors / 5xx / 429. On a 4xx, fail straight away.
- Errors are thrown with the node name + part index + status + body snippet, so `lib/platform-error.ts` rules keep matching (update the rules that key on `LI Download Video` / `Split Video Into Parts`).
- Remove `LI Download Video`, `Merge Video Upload`, `Split Video Into Parts`, `LI Upload Video Binary`, `Collect Video Part ETags`.

### 15.5 YouTube (`youtube-poster.json`)

New flow: `Validate Payload` → `Initiate Resumable Upload` (add `X-Upload-Content-Length` from the payload) → **`YT Relay Video`** (Code) → success callback.

`YT Relay Video` uses YouTube's **chunked** resumable upload rather than one big PUT:
- Chunk size is a multiple of 256 KiB (proposed 16 MiB). Each chunk: ranged S3 GET, then PUT to the session URL with `Content-Range: bytes a-b/total`.
- Response `308` = continue from the `Range` header it returns (trust YouTube's offset, not ours). `200`/`201` on the last chunk = done, and its body has the video id the callback needs.
- On a network error or 5xx: query the session (`PUT` with `Content-Range: bytes */total`) to get the committed offset, then resume from there. This retries up to N times, so a failure at 900 MB no longer restarts from 0.
- Chunks must be sequential (YouTube requirement). Prefetch the next S3 chunk during the current PUT.
- Remove `Download Video`, `Merge`, `Upload Video Binary`.

### 15.6 Build order

0. **Spike (half a day):** in the dev n8n (untagged `latest` image, so n8n 2.x with task runners), confirm inside a Code node: `this.helpers.httpRequest` with `encoding: 'arraybuffer'` + `returnFullResponse` for a ranged GET, and a PUT with a Buffer body that returns response headers. **If it fails**, fall back to Node 18+ global `fetch`, or `require('https')` with `NODE_FUNCTION_ALLOW_BUILTIN=https` set on the **runner** (not just the main container). Record the result here before step 1.
1. Backend: `media_size_bytes` in the payloads, with tests. (The LinkedIn 500 MB check from 15.9 is already built.) `media_content_type` turned out unneeded: the relay takes the content type from S3's response.
2. LinkedIn relay node; standalone test with a 27 MB video (the Sep 22 file) and a ~500 MB video; watch n8n memory (`docker stats`).
3. YouTube chunked relay; the same two sizes, plus kill the network mid-upload to check resume.
4. Update `platform-error.ts` rules for the new node names; update `setup.md` §9 if any env var is needed.
5. Tick the Phase 3 items and update §3's decision note.

### 15.7 Risks

- **Task-runner sandbox (n8n 2.x):** helper availability and Buffer passing across the runner boundary are not verified. That's what step 0 is for.
- **Execution timeout:** a 1 GB YouTube upload can run tens of minutes; check `EXECUTIONS_TIMEOUT` and set a per-request timeout per chunk instead of a whole-file one.
- **LinkedIn upload URL expiry:** part URLs from `initializeUpload` expire; parallel parts shorten total time, which helps.
- **No binary preview** in the n8n UI for these branches. Log part index/offset/status in the node's JSON output for debugging.
- **Queue mode later (§5):** the relay keeps nothing on local disk, so it already fits multiple workers.

### 15.8 Decisions (Kushagra, Sep 30)

1. **Chunked relay** (15.2) replaces §3's raw-stream pipe.
2. **YouTube: chunked resumable upload with resume on failure** (15.5).
3. **LinkedIn part concurrency: start at 1** (decided Oct 1). Background facts (LinkedIn Videos API docs, `li-lms-2026-09`):
   - Part PUTs go to `www.linkedin.com/dms-uploads/...`, not `api.linkedin.com/rest`. The docs don't say whether they count toward the 150-calls-per-member daily limit (§13.1). Either way concurrency changes **how fast** the calls happen, not **how many**: a 400 MB video is 100 parts whether sent 1 or 4 at a time.
   - The docs don't forbid parallel parts. Order only matters in `finalizeUpload`'s `uploadedPartIds`, which the relay sorts by part index.
   - Upload URLs expire together, typically 30 days after `initializeUpload`, so sequential uploads can't run out of time.
   - Parallel helps when each part is latency-bound (S3 → n8n → LinkedIn round trips); it doesn't help if n8n's uplink is already full. Memory: 4 MiB × concurrency, negligible either way.
   - It's a constant in the node, **set to 1** for the first live tests. Measure a 100-200 MB upload, then try 3-4 and keep it only if it's clearly faster with no 429s.
4. **LinkedIn first**, then YouTube.
5. **Facebook / Instagram / Threads stay as they are.** Meta fetches the presigned URL itself; no relay.

### 15.9 Found while planning (Sep 30)

- **LinkedIn video size limit — built Oct 1.** LinkedIn's spec is 75 KB-500 MB for feed video, but our upload cap is 1 GB (`MAX_VIDEO_BYTES`), so a bigger LinkedIn video used to fail only inside n8n. Now `VIDEO_MAX_BYTES` in `lib/capabilities.ts` (LinkedIn: 500 × 1024 × 1024, matching the MB the UI shows) is checked per target in `POST /post-groups` validation against the uploaded file's `sizeBytes`, and sent as `videoMaxBytes` in `GET /capabilities` so the composer blocks submit with the same message: "LinkedIn doesn't support videos over 500 MB — clip.mp4 is 600.0 MB". Other platforms are unaffected. A crop/pad rendition is rendered after create, so it isn't size-checked (rarely larger than the original). The `platform-error.ts` rule stays as a fallback. Tests in `routes/post-groups.limits.test.ts` ("video size").
- **`linkedInCalls` cost (`lib/posting-limits.ts`) assumes each part PUT is one API call** ("12 covers a typical ~20 MB video"). A 500 MB video is 125 parts, which would blow past the 100-call cap if part PUTs really count. If they're on `dms-uploads` and don't count, the cost is flat. Check in LinkedIn's Developer Portal → Analytics after the step 2 test, then either make the cost size-based (`3 + ceil(size / 4 MiB)` + polls) or flat.

### 15.10 As built (Oct 1, 2026)

**Step 0 result (n8n 2.13.4, Node 24, internal task runner):**

| Inside a Code node | Result |
|---|---|
| `this.helpers.httpRequest` (`encoding: 'arraybuffer'`) | 206 with the right length, but the body reaches the Code node as a plain object after crossing the runner boundary. PUT back to S3 stored 14.9 MB of garbage for a 4 MiB part. **Unusable for binary.** |
| global `fetch` | Not defined in the sandbox. |
| `require('https')` | Blocked by default ("Module 'https' is disallowed"). With `NODE_FUNCTION_ALLOW_BUILTIN=https` it works: 206 ranged GET + PUT with ETag, uploaded bytes identical to the source range. ~2.5 s GET + 2.2 s PUT per 4 MiB from the dev machine. |

So the relay uses raw `https` (plus `http` only when a URL is `http:`, which is test-only). `NODE_FUNCTION_ALLOW_BUILTIN: https` is set on the n8n service in `backend/docker-compose.yml` and documented in `setup.md` §9. The internal runner inherits it from the main process. **The dev n8n container must be recreated (`docker compose up -d n8n`) and both workflows re-imported** for this to take effect.

**Backend:** `mediaForDispatch` (`service/media.ts`, was `mediaUrlsForDispatch`) returns `{ mediaUrls, mediaSizes }`: each file's `sizeBytes`, from its rendition when the target has one, `null` for legacy URL posts. `dispatchPost` passes the sizes on, and the LinkedIn and YouTube payloads carry `media_size_bytes` (of `media_urls[0]`).

**`linkedin-poster.json` video branch:** `Route by Media Type` → `LI Probe Video Size` (now a Code node: the payload size, else a `bytes=0-0` ranged GET) → `LI Init Video Upload` (`fileSizeBytes: $json.size_bytes`) → **`LI Relay Video Parts`** → `LI Finalize Video Upload` (ETags from the relay node) → wait → publish. Removed: `LI Download Video`, `Merge Video Upload`, `Split Video Into Parts`, `LI Upload Video Binary`, `Collect Video Part ETags`. Image and carousel branches are unchanged.

**`youtube-poster.json`:** `Validate Payload` → **`YT Probe Video Size`** (same as LinkedIn's, passes the request fields through) → `Initiate Resumable Upload` (adds `X-Upload-Content-Length`) → **`YT Relay Video`** → `Build Success Result`. Removed: `Download Video`, `Merge`, `Upload Video Binary`.

**Relay behaviour (same helper block copied into each relay Code node):**
- Per request: 60 s idle timeout (a stalled connection fails after a minute of no data, not a minute in total); redirects followed (up to 5, same `Range` re-sent; 308 is never treated as a redirect because it's YouTube's "resume incomplete").
- Retries: each ranged GET and each PUT separately, 5 attempts with 2 / 4 / 8 / 16 s waits (~30 s, enough for a short network outage), on network errors, 429 and 5xx. Any other 4xx fails straight away.
- A ranged GET must return 206 with exactly the requested length. A cut-off body is retried; anything else fails as `Reading the media file failed: ...`.
- LinkedIn: `PART_CONCURRENCY = 1` (§15.8). ETags are kept in `uploadInstructions` order; a missing ETag fails the node. The output's `retries` counts retried requests.
- YouTube: 16 MiB chunks, the next one read while the current one uploads. The offset always comes from YouTube's `Range` header on a 308. On a network error, a 5xx/429, or an S3 read that ran out of retries, the node waits (2 s, 4 s, ...), asks the session for its committed offset (`Content-Range: bytes */total`) and resumes from there, up to 5 times. The output's `relay: { resumes, retries, seconds }` shows whether that happened (first version, Oct 1 morning: retries gave up after ~4 s and a failed S3 read wasn't resumed, so a Wi-Fi blip failed the post).
- Errors are thrown as `<status> - <body>`. n8n appends ` [line N]`; `lib/platform-error.ts` now strips that and has rules for `Reading the media file failed` (403/404 → "may have been removed", else "try again"). Tests: `lib/platform-error.test.ts`.

**Testing done:**
- Outside n8n (Node, mock S3/LinkedIn/YouTube servers, 40 MiB random file, 11 LinkedIn parts): bytes identical after an S3 503, a LinkedIn 500 on one part, a 307 redirect, a YouTube connection dropped halfway through a chunk (resumed from the committed offset), and a 308 that took only 256 KiB. A 401 fails without retry and with a parseable message. A 12 s outage of every S3 and YouTube connection mid-upload finished with `resumes: 1` and identical bytes.
- Inside the real n8n task runner (`n8n execute`, the node code copied from the workflow files, mock servers in the container): LinkedIn relay 2 parts, YouTube relay with a dropped connection. Both succeeded with MD5 identical to the source, and a thrown error reached the error output as `{ error: "404 - ... [line 35]" }`.

- Live, through the app on n8n 2.41.4 (Kushagra, Oct 1): a normal-size and a large video posted to LinkedIn and YouTube, the YouTube upload survived Wi-Fi turned off mid-upload, LinkedIn text/image/carousel still post, and a LinkedIn video over 500 MB is refused at creation. All passed.

**Not yet done:** the §15.9 LinkedIn call-cost check in the Developer Portal.
---
*Created: 2026-08-14 | Master Specification for Social Media Auto-Poster SaaS*  
*Updated: 2026-09-06 | Revised architecture: per-platform n8n workflows (not one monolithic workflow), n8n queue mode + Kubernetes/KEDA scaling, backend-owned fan-out/rate-limiting/aggregation. Source: separate planning discussion, recapped by Kushagra.*  
*Updated: 2026-09-10 | Facebook `MULTI_PHOTO` (carousel) confirmed tested/working (§5). Full §2 OAuth detail added for all 5 platforms. `ConnectedAccounts` schema (§7) revised for the three token refresh shapes (`NONE`/`SLIDING_WINDOW`/`ON_DEMAND`). Backend tech stack finalized (§1): Bun + Hono, Docker Postgres + Prisma (driver adapter), Vite + React, BullMQ + ioredis (bunqueue as fallback), Bun native Redis client for pub/sub, Bun native S3 client for object storage. UploadThing evaluated and rejected.*  
*Updated: 2026-09-11 | Token encryption scheme finalized (§7): AES-256-GCM via Bun's `node:crypto`, nonce packed into the ciphertext blob (no separate column), single env-var master key for now, and a `key_version` column added to `ConnectedAccounts` enabling zero-downtime key rotation (old rows decrypt on their original key while a background job re-encrypts them onto the new one).*  
*Updated: 2026-09-11 | BullMQ/ioredis-under-Bun spike test passed (§1) — all 7 reliability scenarios (round-trip, crash recovery, repeatable jobs, retry/backoff, concurrency, graceful shutdown, QueueEvents) confirmed working. Stack risk resolved: BullMQ + ioredis is confirmed primary, `bunqueue` fallback not activated. Phase 1 roadmap item checked off.*  
*Updated: 2026-09-16 | First real end-to-end dispatch loop confirmed working: Facebook OAuth connect (§2.1) → encrypted token storage (§7) → Composer submit → backend `POST /api/posts` → `facebook-poster` n8n workflow → Graph API → callback → `Post.status = PUBLISHED`. §5/§6 flagged with notes on where the actual (simpler, Facebook-only) payload/callback schema currently diverges from this doc's full aspirational design. Phase 1/3 roadmap items checked off for what's genuinely built (Bun+Hono, Prisma schema, Facebook OAuth handler, Integration Dashboard, per-platform n8n workflows, backend callback handler); fan-out dispatcher, rate limiter, queue mode, K8s/KEDA, and non-Facebook OAuth handlers remain open. n8n's dev deployment for the SaaS backend moved to its own project-scoped Docker service (`backend/docker-compose.yml`), separate from the shared container used to build/test the standalone V1 workflows.*  
*Updated: 2026-09-17 | Instagram becomes the second platform wired to the real backend, with a wrinkle the earlier draft didn't anticipate: it has **two independent OAuth connection methods** (§2.2 rewritten) — Facebook Login (rides the existing §2.1 dialog) and standalone Instagram Login (new `lib/instagram.ts`/`routes/auth/instagram.ts`) — which can both connect the same physical account but issue tokens valid on different Graph API hosts. Fixed a real bug where the two methods clobbered each other's tokens by adding `connection_method` to `ConnectedAccounts`' unique key (§7). `service/n8n.ts` gained `buildInstagramPayload`/`dispatchInstagramToN8n` and a `GRAPH_HOST` lookup so the correct host is resolved backend-side and passed to n8n as data (§5) rather than n8n guessing; also a 24h token-expiry fail-fast guard since Instagram Login tokens expire and there's no refresh worker yet. `instagram-poster.json` callback nodes gained the `x-callback-secret` header, matching `facebook-poster`. Phase 1/3 roadmap items updated.*  
*Updated: 2026-09-21 | Fixed a Postgres FK-violation (`23001`) on disconnecting an account with post history — `Posts.connected_account_id` is `RESTRICT`, so the hard `DELETE` used by `DELETE /api/integrations/:id` failed outright. Replaced with a soft-delete: `ConnectedAccounts.disconnected_at` (§7, new column) is stamped instead of deleting the row; every read path that lists/resolves an account now filters it out, and reconnecting via OAuth (same composite key from the Sep 17 fix) clears it automatically, reviving the row and its post history.*
*Updated: 2026-09-21 | Threads becomes the third platform wired to the real backend (§2.3 rewritten, §5/§7 updated): `lib/threads.ts`/`routes/auth/threads.ts` implement the Threads Login OAuth flow (own `THREADS_APP_ID`/`SECRET` on the same Meta App as Facebook), `ConnectedAccounts.connection_method` gained a `THREADS_LOGIN` value (migration `20260921043412_add_threads_login`), and `service/n8n.ts` gained `buildThreadsPayload`/`dispatchThreadsToN8n` dispatching to `threads-poster.json`. Threads' payload is the simplest of the three platforms — just `{ access_token }`, no page/business id — since Threads posts always target the caller's own `/me/threads`. `threads-poster.json`'s callback nodes gained the `x-callback-secret` header, matching `facebook-poster`/`instagram-poster`. Same deferred-refresh posture as Instagram Login: a 24h expiry fail-fast guard exists, but no background sliding-window refresh worker yet.*
*Updated: 2026-09-22 | Threads OAuth testing **blocked, not abandoned**: the code from Sep 21 is complete and untouched, but the Meta App Dashboard won't save a Valid OAuth Redirect URI for the "Access the Threads API" use case — its save action 404s on Meta's own internal endpoint regardless of browser, cache state, or account permissions, with Basic Settings fully complete. Full diagnostic trail and prioritized next steps (strip `business_id` context → VPN region test → second-account test → last-resort app recreation) logged in `history.md` Session 23. Deliberately set aside in favor of scoping the LinkedIn workflow (deferred-to-V2 platform, see header) rather than continuing to troubleshoot a platform-side bug outside our control.*
*Updated: 2026-09-22 | `linkedin-poster.json` built and standalone-tested (personal-profile text/image/video posts via the LinkedIn Posts API, `LinkedIn-Version: 202609`) — not yet wired to the backend dispatcher, since LinkedIn is a V2-deferred platform (see header). Its image/video branches were initially built on the same `Download` → `Merge` → `Upload Binary` pattern as `youtube-poster.json`. Planning-only session (no code changes retained): discussed applying the §3 streaming-relay fix to LinkedIn's video branch, locked in the decision (video-only; redirect-following built in from the start; both LinkedIn and YouTube eventually get it) documented in §3's new "Streaming-Relay Decision" subsection, and Phase 3 roadmap updated — implementation deliberately deferred until a real S3 bucket exists (Phase 2, currently blocked on AWS account setup) to test the relay against real presigned URLs.*
*Updated: 2026-09-22 | Real end-to-end testing of `linkedin-poster.json` surfaced (and fixed) a genuine correctness bug beyond the planning-only streaming discussion above: LinkedIn's `initializeUpload` returns one `uploadInstructions` byte-range entry per part, capped at exactly 4,194,304 bytes (4 MiB) — a video over that size needs a real multi-part PUT, not just a single-shot upload. Implemented via two new Code nodes (`Split Video Into Parts`, `Collect Video Part ETags`) using n8n's documented `this.helpers.getBinaryDataBuffer`/`prepareBinaryData` API, letting the existing single-part PUT node run once per item unchanged; confirmed working end-to-end on a 27 MB test video. This landed the now-confirmed 4 MiB-per-part limit, which **revised §3's "Streaming-Relay Decision"**: rather than one whole-file streaming relay, LinkedIn's version is now planned as one ranged-S3-GET-to-PUT stream *per part* (`Range: bytes=firstByte-lastByte`), so at most one part (≤4 MiB) is ever buffered at once regardless of total video size — a strict improvement over both the original whole-file-relay plan and the currently-shipped whole-file-buffer-then-slice implementation. Still not built — still blocked on an S3 bucket existing (§3, Phase 2). See `history.md` Session 24 for the full debugging trail.*
*Updated: 2026-09-23 | Threads' Sep 22 OAuth redirect-URI blocker (§2.3) cleared — a real Threads account connected end-to-end for the first time, which surfaced a genuine frontend bug rather than an OAuth problem: `frontend/src/routes/composer.tsx` maintains its own hardcoded platform allowlist (`PostablePlatform` union, `MEDIA_TYPES_BY_PLATFORM`, `PLATFORM_LABELS`, the `postableAccounts` filter) completely separate from the backend's `SUPPORTED_MEDIA_TYPES` — Threads' OAuth/dispatch/n8n-workflow support was already complete, but the connected account never appeared in the "Post as" dropdown because composer.tsx simply never listed `THREADS`. Fixed by adding Threads to all four spots. **Added `CAROUSEL` support to Threads** the same day (§4/§5): `threads-poster.json` gained a carousel branch (split media URLs → per-image child containers with `is_carousel_item=true` → aggregate IDs → parent container with `media_type=CAROUSEL&children=...` → publish), `backend/src/routes/posts.ts`'s `SUPPORTED_MEDIA_TYPES.THREADS` and the composer's Threads media-type list both updated to match — image-only, mirroring the existing Facebook/Instagram carousel scope. **Documented, not built**: confirmed via Meta's own API guidance that the Instagram Reels/Threads Video fixed-`Wait`-then-publish pattern (in place since the original standalone workflows, `history.md` Session 8/13) is a real failure mode, not just a theoretical one — a near-size-limit video (Threads: 1GB/5min) on a slow connection can still be mid-processing when the fixed wait expires, and the publish call fails outright rather than degrading gracefully. Full gap writeup and planned poll-loop fix added to §6 ("Known Gap: Container-Status Polling Before Publish"); Phase 3 roadmap updated. No code changes for this part — deliberately deferred per Kushagra's instruction to document only.*
*Updated: 2026-09-23 | Planning only: added §3 "Per-Platform Media Fitting" to replace the old one-line cropper note — keep one master upload and store per-platform crop settings, `sharp`/`ffmpeg` rendering (explicitly not an LLM), a per-platform preview grid with a ratio-locked cropper and safe zones, blurred-background padding instead of black bars, a render worker on its own BullMQ queue, and optional outpainting later. Phase 2 roadmap split into four matching items; step 1 (dimension probe + warnings) can be built before S3.*
*Updated: 2026-09-23 | **YouTube becomes the fifth platform wired to the real backend** (§2.4, §5, §6, §7). Google OAuth connect flow (`lib/youtube.ts`, `routes/auth/youtube.ts`) with `access_type=offline&prompt=consent`, `youtube.upload` + `youtube.readonly` scopes, and callback guards for an unticked upload scope or a channel-less Google account. First real `ON_DEMAND` refresh implementation (`service/youtube-token.ts`): stored access token reused while >5 min from expiry, otherwise refreshed and persisted; an `invalid_grant` nulls the refresh token and surfaces `needsReconnect`. Schema: `ConnectionMethod.YOUTUBE_LOGIN`, `MediaType.SHORTS`, new nullable `Posts.platform_options` JSON column (migration `20260923040000_add_youtube`, hand-written and applied via `migrate deploy` to avoid the pre-existing `_prisma_migrations` drift forcing a reset). `youtube-poster.json` gained the `x-callback-secret` header plus `made_for_kids`/`tags`/`category_id` payload fields (category no longer hardcoded to 22). YouTube joins Facebook/LinkedIn on the **single shared video-status queue** — kept shared rather than split per platform (§6) — refactored to a per-platform status-check table and a `POLL_POLICY` record with a custom BullMQ backoff; YouTube polls on capped exponential backoff (~11 checks / ~33 min vs. 60 fixed). Frontend: Connect YouTube button + error toasts, composer YouTube fields (title, visibility, category, made-for-kids, tags; caption relabelled "Description"), and the history page shows the video title. Not yet confirmed with a live end-to-end post; unaudited-project uploads are forced private (§2.4).*
*Updated: 2026-09-24 | Planning only: new §9 "App Authentication, Sessions & Workspaces". Google-only sign-in (OIDC, auth code + PKCE + nonce, separate Google Cloud project), opaque session cookies backed by Redis rather than stateless JWTs (immediate revocation), 7-day sliding sessions. Workspace tenancy for agencies (individuals get an auto-created Personal workspace), email invites auto-accepted on Google sign-in, no roles in V1 beyond workspace owner. Single-origin dev setup — the one free ngrok domain repointed at Vite, which proxies `/api` to the backend, so no platform redirect URIs change. §7 flagged as pending the workspace migration; Phase 1 roadmap item added.*
*Updated: 2026-09-29 | §9.7 Phase E backend built: OWNER/ADMIN/MEMBER roles (owner derived from `owner_user_id`, `memberships.role` = ADMIN|MEMBER), owner-only member/invite management, ADMIN manages connected accounts, one non-transferable owner who cannot leave, single-user undeletable Personal workspace (`is_personal`), soft delete (`deleted_at`) hiding a workspace everywhere via the membership check, invites to existing accounts applied immediately, 20/hour per-user invite rate limit. §9.1 rows revised (no longer "no roles in V1"); §9.8 gains a V2 per-tier member cap and a list of possible future roles.*
*Updated: 2026-09-29 | Planning only: new §10 "Multi-Posting (Post Groups) & Scheduling" — `PostGroup` parent over per-target `Post` rows, media-kind-first composer replacing the old one, per-platform caption overrides, all-or-nothing validation with one-click deselect, per-target BullMQ publish jobs (also used for scheduling), locked `recomputeGroupStatus` aggregation, callback-deadline jobs, webhook idempotency, manual per-target retry, ffprobe-verified YouTube Shorts, silent Instagram double-connection dedupe.*
*Updated: 2026-09-29 | New §11 "Media Uploads to S3": composer URL fields replaced by direct browser-to-S3 uploads (presigned POST for images, presigned multipart for videos), `media_assets` table, magic-byte verification, presigned GETs signed at dispatch time, 15-day retention counted from send time with an hourly cleaner, CloudFormation template for the bucket. Storage client switched from Bun's native S3 client to AWS SDK v3 (§11.2). Phase 2 S3 item ticked.*  
*Updated: 2026-09-30 | New §10.9: n8n failure text is mapped to short user-facing messages by a rules table (`lib/platform-error.ts`), raw text kept in `PostLog`; manual retry capped at 5 sends per target (`canRetry` in the API). LinkedIn video size probe switched from HEAD to a ranged GET (HEAD is refused on GET-presigned S3 URLs).*
*Updated: 2026-09-30 | Planning only: new §12 "Per-Platform Media Fitting — Implementation Plan" turning §3 into three build steps: dimensions probed at upload complete, `surfaces` fit rules in `/api/capabilities`, CSS-only preview grid (plain ratio frames) with safe zones, `react-easy-crop` cropper, `media_fits` (per target × asset, relative rect, CROP/PAD) and shared `media_renditions`, eager `render` BullMQ queue (`sharp` images, `ffmpeg` video), per-target dispatch URLs, Instagram images always rendered to JPEG. §12.9 records Kushagra's decisions: server-side rendering for images and video, fits editable per account (shared per surface by default), user must choose crop or pad on strict surfaces, video ships with images, blur-pad default for Story/Reels images. Phase 2 roadmap items point at §12.*
*Updated: 2026-09-30 | §12 step 1 built (§12.10): media dimensions stored at upload (`sharp` for images, ffprobe for video; migration `20260930090000_add_media_dimensions`), per-platform `surfaces` fit rules in `/api/capabilities`, API-rejected shapes validated per target, Shorts check on stored dimensions, and a read-only per-platform preview grid with safe zones in the composer. Phase 2 roadmap item ticked; live upload test pending.*
*Updated: 2026-09-30 | §12 step 2 built (§12.11): per-platform crop / blur-pad / Instagram JPEG conversion. `media_renditions` + `post_media_renditions` (migration `20260930120000_add_media_renditions`), presets in `/api/capabilities`, `mediaFits` per target on `POST /post-groups`, `media-render` BullMQ queue rendering with `sharp` (images) and `ffmpeg` (video) right after create, publish waits for renders and signs rendition keys, Adjust dialog with `react-easy-crop` and per-account customizing in the composer. The "Instagram only accepts JPEG" error is gone. Renders verified against S3; composer dialog and live posts not yet tested.*
*Updated: 2026-09-30 | Planning only: new §13 "Per-Platform Posting Limits". Official limits checked per platform (Instagram 50-100 and Threads 250 posts per rolling 24 h, LinkedIn 150 calls per member per UTC day, YouTube project-wide units, Facebook none published). The Sep 2026 block was Meta's code 368 spam check, not a quota, so the plan adds pacing (minimum gap, per-hour cap), daily caps at about half the published limits, a 24 h duplicate guard and a cooldown circuit breaker. Limits are keyed on the platform account, not the app user or `ConnectedAccount`. Reservations live in a Postgres `dispatch_slots` table behind an advisory lock. Open questions in §13.9.*
*Updated: 2026-09-30 | §13.9 decisions recorded: 1 h auto-delay allowance, fixed caps (not adjustable per workspace), duplicates blocked outright, targets waiting on a cooled-down account fail (for every cooldown reason) instead of being held, and no early clearing. First build covers Facebook, Instagram, Threads, LinkedIn and YouTube.*
*Updated: 2026-09-30 | §13 step 1 built (§13.10.1): migration `20260930170000_add_posting_limits` (`dispatch_slots`, `account_cooldowns`, `CooldownReason`), `lib/posting-limits.ts` with the fixed policy table, LinkedIn call costs, UTC/Pacific calendar days, the `fitsAt`/`nextFreeTime` slot search and the duplicate-guard hash, `POSTING_LIMITS_PROFILE` (`standard`|`dev`), and 22 `bun test` cases. Nothing wired into posting yet.*
*Updated: 2026-09-30 | §13 step 2 built (§13.10.2): `service/posting-limits.ts` — `reserveSlot` under per-account Postgres advisory locks (duplicate check, pause-aware, multi-budget for YouTube, `NO_SLOT` with the next free time past `latest`), `releaseSlot`/`bookedSlotAt`, `setCooldown` (never shortens)/`activeCooldown`, and `accountUsage`. 11 database tests, including a concurrency test shown to fail without the lock. Still not wired into posting.*
*Updated: 2026-09-30 | §13 step 3 built (§13.10.3): the posting limiter now drives real posting. Create books every target inside its transaction (1 h auto-delay, duplicates refused, all-or-nothing 400 with `nextFreeAt`), pushed-back "post now" targets become `SCHEDULED` and are queued at their slot, the publish worker fails paused accounts and releases slots on every failure before hand-off, retry books first (409 when paused or full), cancel releases slots, the reconciler covers pushed-back targets, targets expose `sendAt`, and create is limited to 30 per user per hour. Composer results panel keeps polling mixed groups. 7 route/worker tests (queues and n8n stubbed); 40/40 pass.*
*Updated: 2026-09-30 | §13 step 4 built (§13.10.4): `lib/limit-errors.ts` classifies raw platform errors (Meta 368 → 24 h spam pause, Instagram 2207042 / Threads limit → rolling 24 h, Meta throttling codes and 429 → 1 h, YouTube `quotaExceeded` → app-wide until Pacific midnight, `uploadLimitExceeded` → 24 h, LinkedIn 429 → UTC midnight). `service/limit-pauses.ts` sets the pause and fails that account's waiting posts due before it ends, releasing their slots. Wired into the n8n callback and the video-status poller; History wording added for 368, the Instagram limit and the YouTube project quota. 49/49 tests pass.*
*Updated: 2026-09-30 | §13 step 5 built (§13.10.5): `GET /posting-limits` (used / queued / cap / window / reset / next free time / pause per account); app setup moved to `app.ts` and `bun run openapi` writes the spec without starting workers; dashboard usage bars and Paused badges; composer disables paused accounts and "post now" accounts with no slot within the hour, lists pushed-back accounts with their time, and offers "Schedule for {time}" after a limit refusal; post cards show "Waiting for its posting limit — goes out at …". 51/51 tests pass; UI not yet checked in a browser.*
*Updated: 2026-09-30 | §13 step 6 (pausing before a limit is hit, using Meta's usage headers and the Instagram/Threads live publishing-limit endpoints) deferred to V2 by Kushagra. The plan, the n8n `$json` → `$json.body` rework it needs, and why it wouldn't have prevented the code-368 block are recorded in §13.12. §13 status updated: steps 1-5 built.*  
*Updated: 2026-09-30 | Planning only: new §15 "Video Streaming Relay". S3 multipart and LinkedIn multipart are unrelated (S3 stores one object); today's LinkedIn/YouTube video branches still download the whole file into n8n. Proposed: a Code node relaying bounded ranged-GET chunks (LinkedIn per 4 MiB part, in parallel; YouTube chunked resumable with resume on failure), file size sent in the payload, spike on n8n 2.x task runners first. Decisions in §15.8 (chunked relay, YouTube chunked resumable with resume, LinkedIn first, Meta unchanged); LinkedIn part concurrency still open.*  
*Updated: 2026-09-30 | Planning only: new §14 "Observability". Grafana Cloud with OpenTelemetry chosen (Bun rules out vendor agents). Plan: `otel.ts` NodeSDK bootstrap with `@hono/otel`, Prisma instrumentation and query-string redaction; pino logs with trace ids shipped over OTLP; `bullmq-otel` on every queue and worker; a traced `fetch` that sends `traceparent` to n8n, whose native OTel (preview, 2.19+) continues the trace through the workflow and back into the callback; low-cardinality business metrics; Grafana Faro in the frontend; dashboards and alerts; `grafana/otel-lgtm` locally. Six build steps in §14.11. §14.10 decisions: Faro in the first build, n8n node spans on, Faro off locally, scheduled (delayed) sends get their own trace with a span link back to the create request.*
*Updated: 2026-10-01 | §14 step 1 built (§14.11.1): `backend/src/otel.ts` (NodeSDK, OTLP traces + metrics, Prisma instrumentation, query-string redaction, 4xx not marked as errors), `@hono/otel` as the first middleware, user/workspace span attributes, `otel-lgtm` in compose (Grafana on :3001). Spike under Bun passed: incoming `traceparent` continued, Prisma spans nested under the request span with SQL text, HTTP metrics in Prometheus. 51/51 tests pass.*
*Updated: 2026-10-01 | §14 step 2 built (§14.11.2): `lib/logger.ts` (pino with trace ids, in-process bridge to the OTel Logs SDK → Loki, `err` as `exception.*`), `middleware/request-log.ts` replacing `hono/logger`, and every `console.*` call except `lib/env.ts` moved to structured fields with fixed messages. Log → trace link checked in local Grafana. 51/51 tests pass.*
*Updated: 2026-10-01 | §14 step 3 built (§14.11.3): `bullmq-otel` on every queue and worker; delayed publishes, deadlines and video-status polls start their own trace with a span link back (`queue/telemetry.ts`); root spans for the reconcilers and media cleaner; `tracedFetch` for all 17 outbound calls, sending `traceparent` only to n8n; n8n pinned to 2.41.4 with `N8N_OTEL_*` in compose. Parent/link/propagation/redaction checked in Tempo with a throwaway queue. The n8n leg needs the running n8n container upgraded from 2.13.4.*
*Updated: 2026-10-01 | §14 step 4 built (§14.11.4): `lib/metrics.ts` business metrics (dispatched, completed by outcome, deadline hits, n8n dispatch time, limit pauses and refusals, render time, uploads) with fixed-set labels only, and a `smposting_queue_jobs` gauge per queue and state. Send-to-published duration deferred (needs a dispatch timestamp column). Queue gauge, BullMQ and HTTP metrics checked in local Prometheus.*
*Updated: 2026-10-01 | §14 step 5 built (§14.11.5): Grafana Faro in the frontend (`lib/telemetry.ts`), lazy-loaded and only when `VITE_FARO_URL` is set, with route views (ids as `:id`), user id, and composer/upload/crop events. Optional local receiver: `alloy` compose service under the `faro` profile forwarding to otel-lgtm. Build and the receiver → Loki path checked; not yet checked in a browser.*
*Updated: 2026-10-01 | §14 step 3 exit check passed: n8n upgraded to 2.41.4 (backup first), and a real Facebook post produced one trace from the browser through the backend, BullMQ, the `facebook-poster` workflow and its nodes, and back via the n8n callback, with the backend log lines linked to it.*
*Updated: 2026-10-01 | §14 step 6 part 1 (§14.11.6): four Grafana dashboards (publishing, API, queues and media, frontend) as portable JSON in `observability/dashboards/` with an import script; publishing counters seeded at 0 so a first post is counted. Every panel query checked against local Grafana.*
*Updated: 2026-10-01 | §14 step 6 part 2 (§14.11.7): five Grafana-managed alert rules (platform failure rate, n8n no-callback, publish job crash, API 5xx, Meta spam block) in `observability/alerts/rules.json` with an import script that also creates the email contact point; pause counters seeded at 0. All rules healthy in local Grafana.*
*Updated: 2026-10-01 | §14 Grafana Cloud wiring deferred by Kushagra; the remaining setup steps are listed in §14.11.7. Steps 1-5 and the local dashboards and alerts go to review as one PR.*
*Updated: 2026-10-01 | §15.8: LinkedIn part concurrency decided (start at 1). §15.9: LinkedIn videos over 500 MB are now refused at post creation (backend validation + composer, `VIDEO_MAX_BYTES` in `lib/capabilities.ts`, exposed as `videoMaxBytes` in `/capabilities`).*  
*Updated: 2026-10-01 | §15 steps 0-4 built (§15.10): in n8n 2.x only raw `https` works for binary in a Code node (`NODE_FUNCTION_ALLOW_BUILTIN=https`); LinkedIn video now relays 4 MiB parts from S3 (`LI Relay Video Parts`), YouTube uses a chunked resumable relay with resume-on-failure (`YT Relay Video`); payloads carry `media_size_bytes`; `platform-error.ts` handles the relay's errors. Mock-tested inside n8n; live platform test pending.*
*Updated: 2026-10-02 | §6 video-status poller: when the status check throws (network error, revoked token), the target now fails with the real reason on the last attempt instead of the job vanishing and the post waiting 90 min for the callback deadline; an expired or revoked token fails on the first check (`isAccountAccessError`); a `worker.on("failed")` backstop covers anything thrown outside the check. 68/68 tests pass. A reconciler for overdue `PROCESSING` targets is added to Phase 3 as the follow-up.*
*Updated: 2026-10-02 | §6 "Lost jobs": `posts.dispatched_at` (migration `20261002070000_add_post_dispatched_at`, backfilled for rows already `PROCESSING`) is stamped just before the n8n hand-off and cleared on retry. A new `reconcileInFlight` runs every 5 min with the schedule reconciler: never-sent `PROCESSING` targets without a pending publish job are queued again, and sent ones past their callback deadline + 5 min grace are failed with the deadline message, so a Redis restart can no longer leave a post stuck. The column also unblocks the deferred §14 send-to-published metric. 74/74 tests pass.*
