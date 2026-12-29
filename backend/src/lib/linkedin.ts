import type { ConnectedAccount } from "@prisma/client";
import { env } from "./env";
import { tracedFetch } from "./tracing";

interface LinkedInApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
}

// Sign In with LinkedIn using OpenID Connect + "Share on LinkedIn" — unlike
// Facebook/Instagram/Threads, there's no separate Page/Business resolution
// step or long-lived-token exchange call. The access token is scoped
// directly to the authenticated member and is valid for 60 days with NO
// refresh token issued at all (see RefreshStrategy.REQUIRES_RECONNECT in
// schema.prisma — the member has to redo the OAuth consent screen once it
// expires, there's nothing to proactively refresh).
// openid+profile let us resolve the member's own urn:li:person:{sub} via
// /v2/userinfo instead of asking for it to be pasted in manually (see
// fetchProfile below); w_member_social is what actually authorizes posting.
export const PROFILE_APP: LinkedInApp = {
  clientId: env.LINKEDIN_CLIENT_ID,
  clientSecret: env.LINKEDIN_CLIENT_SECRET,
  redirectUri: `${env.PUBLIC_BACKEND_URL}/api/auth/linkedin/callback`,
  scopes: ["openid", "profile", "w_member_social"],
};

// Posting as a Page (organization) needs the Community Management API, which
// LinkedIn only grants to an app with no other product on it — so Pages go
// through a second LinkedIn app with its own credentials, and there's no
// openid (hence no fetchProfile) on its tokens. Null until both credentials
// are set. Changing these scopes invalidates every token already issued.
// https://learn.microsoft.com/en-us/linkedin/shared/linkedin-api-partner-support-guide
export function pagesApp(): LinkedInApp | null {
  if (!env.LINKEDIN_PAGES_CLIENT_ID || !env.LINKEDIN_PAGES_CLIENT_SECRET) return null;
  return {
    clientId: env.LINKEDIN_PAGES_CLIENT_ID,
    clientSecret: env.LINKEDIN_PAGES_CLIENT_SECRET,
    redirectUri: `${env.PUBLIC_BACKEND_URL}/api/auth/linkedin-pages/callback`,
    // Listing and naming the member's Pages; posting as them.
    scopes: ["rw_organization_admin", "w_organization_social"],
  };
}

export function buildAuthUrl(app: LinkedInApp, state: string): string {
  const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", app.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", app.scopes.join(" "));
  return url.toString();
}

export interface LinkedInToken {
  access_token: string;
  expires_in: number;
}

export async function exchangeCodeForToken(app: LinkedInApp, code: string): Promise<LinkedInToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: app.clientId,
    client_secret: app.clientSecret,
    redirect_uri: app.redirectUri,
  });

  const response = await tracedFetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    throw new Error(
      `LinkedIn token exchange failed (${response.status}): ${await response.text()}`,
    );
  }
  return response.json() as Promise<LinkedInToken>;
}

export interface LinkedInProfile {
  sub: string; // person URN suffix -> urn:li:person:{sub}
  name: string;
}

export async function fetchProfile(accessToken: string): Promise<LinkedInProfile> {
  const response = await tracedFetch("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new Error(`LinkedIn profile fetch failed (${response.status}): ${await response.text()}`);
  }
  return response.json() as Promise<LinkedInProfile>;
}

// Bump periodically per LinkedIn's versioning docs (supported for a minimum
// of one year) — kept in sync with the same constant hardcoded into every
// HTTP node's LinkedIn-Version header in linkedin-poster.json.
const LINKEDIN_VERSION = "202609";

function restHeaders(accessToken: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "LinkedIn-Version": LINKEDIN_VERSION,
    "X-Restli-Protocol-Version": "2.0.0",
  };
}

interface OrganizationAcls {
  // LinkedIn's docs show the Page's URN under either name.
  elements: { organization?: string; organizationTarget?: string }[];
  paging?: { links?: { rel: string }[] };
}

const ACL_PAGE_SIZE = 10;

// Numeric ids of the Pages the member is a super admin of. Other roles can
// post text, but LinkedIn only lets ADMINISTRATOR look the Page up and
// upload media for it.
async function fetchAdministeredPageIds(accessToken: string): Promise<string[]> {
  const ids = new Set<string>();
  for (let start = 0; ; start += ACL_PAGE_SIZE) {
    const url = new URL("https://api.linkedin.com/rest/organizationAcls");
    url.searchParams.set("q", "roleAssignee");
    url.searchParams.set("role", "ADMINISTRATOR");
    url.searchParams.set("state", "APPROVED");
    url.searchParams.set("count", String(ACL_PAGE_SIZE));
    url.searchParams.set("start", String(start));
    const response = await tracedFetch(url.toString(), { headers: restHeaders(accessToken) });
    if (!response.ok) {
      throw new Error(`LinkedIn Pages fetch failed (${response.status}): ${await response.text()}`);
    }
    const data = (await response.json()) as OrganizationAcls;
    for (const acl of data.elements) {
      const urn = acl.organization ?? acl.organizationTarget ?? "";
      // organizationBrand is the old URN of a Showcase Page; same id.
      const id = /^urn:li:organization(?:Brand)?:(\d+)$/.exec(urn)?.[1];
      if (id) ids.add(id);
    }
    if (data.elements.length === 0 || !data.paging?.links?.some((link) => link.rel === "next")) {
      return [...ids];
    }
  }
}

// Who a post is published as, and who owns its uploaded media.
export function authorUrn(
  account: Pick<ConnectedAccount, "connectionMethod" | "platformAccountId">,
): string {
  const type = account.connectionMethod === "LINKEDIN_PAGE" ? "organization" : "person";
  return `urn:li:${type}:${account.platformAccountId}`;
}

export interface LinkedInPage {
  id: string; // organization URN suffix -> urn:li:organization:{id}
  name: string;
}

// One lookup per Page: the batch endpoint is blocked for apps in the
// Community Management API's Development tier.
export async function fetchPages(accessToken: string): Promise<LinkedInPage[]> {
  const pages: LinkedInPage[] = [];
  for (const id of await fetchAdministeredPageIds(accessToken)) {
    const response = await tracedFetch(`https://api.linkedin.com/rest/organizations/${id}`, {
      headers: restHeaders(accessToken),
    });
    // A deactivated Page is still listed above; it can't be posted to.
    if (response.status === 404) continue;
    if (!response.ok) {
      throw new Error(`LinkedIn Page fetch failed (${response.status}): ${await response.text()}`);
    }
    const page = (await response.json()) as { localizedName: string };
    pages.push({ id, name: page.localizedName });
  }
  return pages;
}

// Normalizes LinkedIn's videos.status ("AVAILABLE" | "PROCESSING_FAILED" |
// still processing) onto the same "ready"|"error"|"processing" union
// lib/facebook.ts's getVideoStatus returns, so
// queue/video-status-worker.ts can branch on either platform uniformly.
export async function getVideoStatus(accessToken: string, videoUrn: string): Promise<string> {
  const response = await tracedFetch(
    `https://api.linkedin.com/rest/videos/${encodeURIComponent(videoUrn)}`,
    {
      headers: restHeaders(accessToken),
    },
  );
  if (!response.ok) {
    throw new Error(
      `LinkedIn video status fetch failed (${response.status}): ${await response.text()}`,
    );
  }
  const data = (await response.json()) as { status: string };
  if (data.status === "AVAILABLE") return "ready";
  if (data.status === "PROCESSING_FAILED") return "error";
  return "processing";
}
