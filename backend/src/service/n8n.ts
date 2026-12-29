import type { ConnectedAccount, ConnectionMethod, MediaType, Post } from "@prisma/client";
import { TOKEN_EXPIRY_BUFFER_MS } from "../lib/capabilities";
import { decrypt } from "../lib/crypto";
import { env } from "../lib/env";
import { authorUrn } from "../lib/linkedin";
import { getFreshYouTubeAccessToken } from "./youtube-token";
import { tracedFetch } from "../lib/tracing";
import { n8nDispatchDuration, secondsSince } from "../lib/metrics";

// facebook-poster.json's "Route by Media Type" switch matches on these exact
// strings, not our Prisma MediaType enum values.
const N8N_MEDIA_TYPE: Record<MediaType, string> = {
  TEXT: "TEXT",
  IMAGE: "PHOTO",
  VIDEO: "VIDEO",
  CAROUSEL: "MULTI_PHOTO",
  REELS: "REELS",
  STORIES: "STORIES",
  SHORTS: "SHORTS",
};

// instagram-poster.json's HTTP Request nodes build their URL from this host —
// Facebook-Page-issued IG tokens only work against graph.facebook.com, while
// Instagram Login tokens only work against graph.instagram.com (see
// lib/instagram.ts).
const GRAPH_HOST: Record<Extract<ConnectionMethod, "FACEBOOK_PAGE" | "INSTAGRAM_LOGIN">, string> = {
  FACEBOOK_PAGE: "https://graph.facebook.com",
  INSTAGRAM_LOGIN: "https://graph.instagram.com",
};

export interface FacebookDispatchPayload {
  post_id: string;
  user_id: string;
  platform: "facebook";
  content: string;
  media_type: string;
  media_urls: string[];
  token: { page_id: string; access_token: string };
  callback_url: string;
}

export function buildFacebookPayload(
  post: Post,
  connectedAccount: ConnectedAccount,
): FacebookDispatchPayload {
  const accessToken = decrypt(connectedAccount.encryptedAccessToken, connectedAccount.keyVersion);

  return {
    post_id: post.id,
    user_id: post.createdByUserId,
    platform: "facebook",
    content: post.caption,
    media_type: N8N_MEDIA_TYPE[post.mediaType],
    media_urls: post.mediaUrls as string[],
    token: {
      page_id: connectedAccount.platformAccountId,
      access_token: accessToken,
    },
    callback_url: `${env.PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`,
  };
}

export interface InstagramDispatchPayload {
  post_id: string;
  user_id: string;
  platform: "instagram";
  content: string;
  media_type: string;
  media_urls: string[];
  token: { ig_business_id: string; access_token: string; graph_host: string };
  callback_url: string;
}

// Standalone Instagram Login tokens expire after ~60 days and there's no
// proactive refresh worker yet — fail fast with a clear error here rather
// than dispatching a doomed request to n8n (see websitePlan.md token
// refresh notes; SLIDING_WINDOW refresh automation is a follow-up). The same
// window is checked at submit time via reconnectReason (lib/capabilities.ts).

export function buildInstagramPayload(
  post: Post,
  connectedAccount: ConnectedAccount,
): InstagramDispatchPayload {
  if (
    connectedAccount.refreshStrategy === "SLIDING_WINDOW" &&
    connectedAccount.tokenExpiresAt &&
    connectedAccount.tokenExpiresAt.getTime() - TOKEN_EXPIRY_BUFFER_MS < Date.now()
  ) {
    throw new Error("Instagram token expired or expiring soon — reconnect the account");
  }

  const accessToken = decrypt(connectedAccount.encryptedAccessToken, connectedAccount.keyVersion);

  return {
    post_id: post.id,
    user_id: post.createdByUserId,
    platform: "instagram",
    content: post.caption,
    // Unlike Facebook's PHOTO/MULTI_PHOTO renaming, instagram-poster.json's
    // Switch node matches on our Prisma MediaType values verbatim — no
    // N8N_MEDIA_TYPE lookup here.
    media_type: post.mediaType,
    media_urls: post.mediaUrls as string[],
    token: {
      ig_business_id: connectedAccount.platformAccountId,
      access_token: accessToken,
      // connectionMethod is only ever FACEBOOK_PAGE/INSTAGRAM_LOGIN for an
      // Instagram-platform account — THREADS_LOGIN never reaches here.
      graph_host:
        GRAPH_HOST[connectedAccount.connectionMethod as "FACEBOOK_PAGE" | "INSTAGRAM_LOGIN"],
    },
    callback_url: `${env.PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`,
  };
}

export interface ThreadsDispatchPayload {
  post_id: string;
  user_id: string;
  platform: "threads";
  content: string;
  media_type: string;
  media_urls: string[];
  token: { access_token: string };
  callback_url: string;
}

// threads-poster.json posts to the caller's own /me/threads — no page/business
// id to resolve, so this payload is simpler than Facebook's/Instagram's.
// media_type values (TEXT/IMAGE/VIDEO) already match the Prisma MediaType
// enum verbatim, same as Instagram — no N8N_MEDIA_TYPE lookup needed.
export function buildThreadsPayload(
  post: Post,
  connectedAccount: ConnectedAccount,
): ThreadsDispatchPayload {
  if (
    connectedAccount.refreshStrategy === "SLIDING_WINDOW" &&
    connectedAccount.tokenExpiresAt &&
    connectedAccount.tokenExpiresAt.getTime() - TOKEN_EXPIRY_BUFFER_MS < Date.now()
  ) {
    throw new Error("Threads token expired or expiring soon — reconnect the account");
  }

  const accessToken = decrypt(connectedAccount.encryptedAccessToken, connectedAccount.keyVersion);

  return {
    post_id: post.id,
    user_id: post.createdByUserId,
    platform: "threads",
    content: post.caption,
    media_type: post.mediaType,
    media_urls: post.mediaUrls as string[],
    token: { access_token: accessToken },
    callback_url: `${env.PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`,
  };
}

export interface LinkedInDispatchPayload {
  post_id: string;
  user_id: string;
  platform: "linkedin";
  content: string;
  media_type: string;
  media_urls: string[];
  // Of media_urls[0]; null when unknown, and the workflow probes instead.
  media_size_bytes: number | null;
  token: { access_token: string; author_urn: string };
  callback_url: string;
}

// linkedin-poster.json's Switch node matches media_type verbatim, same as
// Instagram/Threads — no N8N_MEDIA_TYPE lookup needed.
//
// LinkedIn access tokens have no refresh token at all (see
// RefreshStrategy.REQUIRES_RECONNECT in schema.prisma) — reuses Instagram's/
// Threads' TOKEN_EXPIRY_BUFFER_MS check so a doomed dispatch fails fast here
// with a clear "reconnect" error instead of erroring out inside n8n.
export function buildLinkedInPayload(
  post: Post,
  connectedAccount: ConnectedAccount,
  mediaSizes: (number | null)[] = [],
): LinkedInDispatchPayload {
  if (
    connectedAccount.refreshStrategy === "REQUIRES_RECONNECT" &&
    connectedAccount.tokenExpiresAt &&
    connectedAccount.tokenExpiresAt.getTime() - TOKEN_EXPIRY_BUFFER_MS < Date.now()
  ) {
    throw new Error("LinkedIn token expired or expiring soon — reconnect the account");
  }

  const accessToken = decrypt(connectedAccount.encryptedAccessToken, connectedAccount.keyVersion);

  return {
    post_id: post.id,
    user_id: post.createdByUserId,
    platform: "linkedin",
    content: post.caption,
    media_type: post.mediaType,
    media_urls: post.mediaUrls as string[],
    media_size_bytes: mediaSizes[0] ?? null,
    token: {
      access_token: accessToken,
      author_urn: authorUrn(connectedAccount),
    },
    callback_url: `${env.PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`,
  };
}

export interface YouTubeOptions {
  title: string;
  privacyStatus: "public" | "unlisted" | "private";
  madeForKids: boolean;
  tags: string[];
  categoryId: string;
}

export interface YouTubeDispatchPayload {
  post_id: string;
  user_id: string;
  platform: "youtube";
  media_type: string;
  media_urls: string[];
  // Of media_urls[0]; null when unknown, and the workflow probes instead.
  media_size_bytes: number | null;
  youtube_metadata: {
    title: string;
    description: string;
    privacy: YouTubeOptions["privacyStatus"];
    made_for_kids: boolean;
    tags: string[];
    category_id: string;
  };
  token: { access_token: string };
  callback_url: string;
}

// YouTube has no "post as Short" API flag — it classifies vertical/square
// videos of <=3 min as Shorts on its own. #Shorts in the description is the
// only extra hint we can give, so SHORTS adds it if the user didn't.
const SHORTS_TAG = "#Shorts";

// Async unlike the other builders — ON_DEMAND means the access token may
// need a refresh-token exchange (and a DB write) before it can be sent.
export async function buildYouTubePayload(
  post: Post,
  connectedAccount: ConnectedAccount,
  mediaSizes: (number | null)[] = [],
): Promise<YouTubeDispatchPayload> {
  // routes/post-groups.ts rejects YouTube targets without these before the Post row
  // is created, so this is always set here.
  const options = post.platformOptions as unknown as YouTubeOptions;
  const accessToken = await getFreshYouTubeAccessToken(connectedAccount);

  const alreadyTagged = `${options.title} ${post.caption}`
    .toLowerCase()
    .includes(SHORTS_TAG.toLowerCase());
  const description =
    post.mediaType === "SHORTS" && !alreadyTagged
      ? `${post.caption}\n\n${SHORTS_TAG}`.trim()
      : post.caption;

  return {
    post_id: post.id,
    user_id: post.createdByUserId,
    platform: "youtube",
    media_type: post.mediaType,
    media_urls: post.mediaUrls as string[],
    media_size_bytes: mediaSizes[0] ?? null,
    youtube_metadata: {
      title: options.title,
      description,
      privacy: options.privacyStatus,
      made_for_kids: options.madeForKids,
      tags: options.tags,
      category_id: options.categoryId,
    },
    token: { access_token: accessToken },
    callback_url: `${env.PUBLIC_BACKEND_URL}/api/webhooks/n8n-callback`,
  };
}

// Every workflow's webhook responds on receipt (responseMode: onReceived), so
// a healthy n8n answers in well under a second — this only stops a hung n8n
// from holding a publish-worker slot forever.
const N8N_DISPATCH_TIMEOUT_MS = 15_000;

async function postToN8n(webhookPath: string, payload: unknown): Promise<void> {
  // propagate: n8n continues this trace through the workflow, and its
  // callback brings it back to us (websitePlan.md §14.5).
  const start = performance.now();
  const response = await tracedFetch(
    `${env.N8N_BASE_URL}/webhook/${webhookPath}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(N8N_DISPATCH_TIMEOUT_MS),
    },
    { propagate: true },
  ).finally(() => n8nDispatchDuration.record(secondsSince(start), { workflow: webhookPath }));

  if (!response.ok) {
    throw new Error(`n8n dispatch failed (${response.status}): ${await response.text()}`);
  }
}

export async function dispatchToN8n(payload: FacebookDispatchPayload): Promise<void> {
  await postToN8n("facebook-poster", payload);
}

export async function dispatchInstagramToN8n(payload: InstagramDispatchPayload): Promise<void> {
  await postToN8n("instagram-poster", payload);
}

export async function dispatchThreadsToN8n(payload: ThreadsDispatchPayload): Promise<void> {
  await postToN8n("threads-poster", payload);
}

export async function dispatchLinkedInToN8n(payload: LinkedInDispatchPayload): Promise<void> {
  await postToN8n("linkedin-poster", payload);
}

export async function dispatchYouTubeToN8n(payload: YouTubeDispatchPayload): Promise<void> {
  await postToN8n("youtube-poster", payload);
}

// One target → its platform's workflow. Throws on anything that means the
// post never reached n8n (expired token, n8n down/timeout). mediaSizes lines
// up with post.mediaUrls.
export async function dispatchPost(
  post: Post,
  connectedAccount: ConnectedAccount,
  mediaSizes: (number | null)[] = [],
): Promise<void> {
  switch (connectedAccount.platform) {
    case "FACEBOOK":
      return dispatchToN8n(buildFacebookPayload(post, connectedAccount));
    case "INSTAGRAM":
      return dispatchInstagramToN8n(buildInstagramPayload(post, connectedAccount));
    case "THREADS":
      return dispatchThreadsToN8n(buildThreadsPayload(post, connectedAccount));
    case "LINKEDIN":
      return dispatchLinkedInToN8n(buildLinkedInPayload(post, connectedAccount, mediaSizes));
    case "YOUTUBE":
      return dispatchYouTubeToN8n(await buildYouTubePayload(post, connectedAccount, mediaSizes));
    default:
      throw new Error(`${connectedAccount.platform} accounts can't be dispatched yet`);
  }
}
