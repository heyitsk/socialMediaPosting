import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";

// Connecting LinkedIn profiles and Pages through the real app, with real
// sessions, against the dev database and Redis. Only LinkedIn's own HTTP API
// is replaced; the publish queue is too, so nothing can be queued.
mock.module("../../queue/publish-queue", () => ({
  PUBLISH_QUEUE: "post-publish-test",
  publishJobId: (postId: string, attempt: number) => `publish-${postId}-${attempt}`,
  enqueuePublish: async () => {},
  enqueueCallbackDeadline: async () => {},
  removePublishJob: async () => true,
  hasPendingPublishJob: async () => false,
  callbackDeadlineMs: () => 0,
}));

const { app } = await import("../../app");
const { prisma } = await import("../../db/client");
const { decrypt } = await import("../../lib/crypto");
const { env } = await import("../../lib/env");
const { authorUrn } = await import("../../lib/linkedin");
const { redis } = await import("../../lib/redis");

const RUN = crypto.randomUUID().slice(0, 8);
const realFetch = globalThis.fetch;
const realEnv = { ...env };

let userId = "";
let workspaceId = "";
let cookie = "";
let requests: { url: URL; init?: RequestInit }[] = [];

// What LinkedIn knows: the Pages the member administers, by id. A null name
// is a deactivated Page (404 on lookup).
let linkedInPages: [id: string, name: string | null][] = [];
let pagesStatus = 200;

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function fakeLinkedIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  requests.push({ url, init });
  if (url.pathname === "/oauth/v2/accessToken") {
    return json({ access_token: `token-${RUN}`, expires_in: 5_184_000 });
  }
  if (url.pathname === "/v2/userinfo") return json({ sub: `member${RUN}`, name: "Asha" });
  if (url.pathname === "/rest/organizationAcls") {
    if (pagesStatus !== 200) return json({ message: "nope" }, pagesStatus);
    const start = Number(url.searchParams.get("start"));
    const count = Number(url.searchParams.get("count"));
    return json({
      elements: linkedInPages.slice(start, start + count).map(([id], i) => ({
        // The docs show both field names.
        [i % 2 ? "organization" : "organizationTarget"]: `urn:li:organization:${id}`,
        role: "ADMINISTRATOR",
        state: "APPROVED",
      })),
      paging: { links: start + count < linkedInPages.length ? [{ rel: "next" }] : [] },
    });
  }
  const page = linkedInPages.find(([id]) => url.pathname === `/rest/organizations/${id}`);
  if (page) return page[1] ? json({ localizedName: page[1] }) : json({ message: "inactive" }, 404);
  throw new Error(`unexpected request to ${url}`);
}

const get = (path: string) => app.request(path, { headers: { cookie } });

// Starts a connect and comes back from LinkedIn's consent screen. Returns
// where the browser was sent to, and where it ended up.
async function connect(flow: "linkedin" | "linkedin-pages") {
  const start = await get(`/api/auth/${flow}?workspaceId=${workspaceId}`);
  const consent = new URL(start.headers.get("location") ?? "");
  const state = consent.searchParams.get("state");
  const end = await get(`/api/auth/${flow}/callback?code=abc&state=${state}`);
  return { consent, result: new URL(end.headers.get("location") ?? "").searchParams };
}

const accounts = () =>
  prisma.connectedAccount.findMany({ where: { workspaceId }, orderBy: { accountName: "asc" } });

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `linkedin-${RUN}@test.invalid`, name: "LinkedIn test" },
  });
  userId = user.id;
  const workspace = await prisma.workspace.create({
    data: {
      name: `linkedin-${RUN}`,
      ownerUserId: userId,
      memberships: { create: { userId, role: "ADMIN" } },
    },
  });
  workspaceId = workspace.id;
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  await redis.set(`session:${hash}`, JSON.stringify({ userId, createdAt: Date.now() }), "EX", 300);
  cookie = `__Host-sid=${token}`;
});

beforeEach(() => {
  requests = [];
  linkedInPages = [];
  pagesStatus = 200;
  env.LINKEDIN_PAGES_CLIENT_ID = "pages-client";
  env.LINKEDIN_PAGES_CLIENT_SECRET = "pages-secret";
  globalThis.fetch = fakeLinkedIn as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  env.LINKEDIN_PAGES_CLIENT_ID = realEnv.LINKEDIN_PAGES_CLIENT_ID;
  env.LINKEDIN_PAGES_CLIENT_SECRET = realEnv.LINKEDIN_PAGES_CLIENT_SECRET;
  await prisma.connectedAccount.deleteMany({ where: { workspaceId } });
});

afterAll(async () => {
  await prisma.membership.deleteMany({ where: { workspaceId } });
  await prisma.workspace.delete({ where: { id: workspaceId } });
  await prisma.user.delete({ where: { id: userId } });
});

describe("with the Pages app not configured", () => {
  beforeEach(() => {
    env.LINKEDIN_PAGES_CLIENT_ID = "";
    env.LINKEDIN_PAGES_CLIENT_SECRET = undefined;
  });

  test("Pages can't be connected, and the frontend is told so", async () => {
    for (const path of ["", "/callback"]) {
      const res = await get(`/api/auth/linkedin-pages${path}?workspaceId=${workspaceId}`);
      expect(res.headers.get("location")).toContain("error=linkedin_pages_connect_unavailable");
    }
    expect(await (await get("/api/capabilities")).json()).toMatchObject({ linkedInPages: false });
  });

  test("a profile connects as before and posts as a person", async () => {
    const { consent, result } = await connect("linkedin");
    expect(consent.searchParams.get("scope")).toBe("openid profile w_member_social");
    expect(consent.searchParams.get("client_id")).toBe(env.LINKEDIN_CLIENT_ID);
    expect(result.get("connected")).toBe("linkedin");
    const [account] = await accounts();
    expect(account).toMatchObject({ accountName: "Asha", connectionMethod: "LINKEDIN_LOGIN" });
    expect(account && authorUrn(account)).toBe(`urn:li:person:member${RUN}`);
  });
});

describe("connecting Pages", () => {
  test("uses the Pages app's credentials and scopes", async () => {
    linkedInPages = [["1", "Acme"]];
    const { consent } = await connect("linkedin-pages");
    expect(consent.searchParams.get("client_id")).toBe("pages-client");
    expect(consent.searchParams.get("scope")).toBe("rw_organization_admin w_organization_social");
    expect(consent.searchParams.get("redirect_uri")).toBe(
      `${env.PUBLIC_BACKEND_URL}/api/auth/linkedin-pages/callback`,
    );
    const body = new URLSearchParams(String(requests[0]?.init?.body));
    expect(body.get("client_secret")).toBe("pages-secret");
    expect(await (await get("/api/capabilities")).json()).toMatchObject({ linkedInPages: true });
  });

  test("connects every Page, past the first page of results, minus deactivated ones", async () => {
    linkedInPages = Array.from({ length: 12 }, (_, i) => [String(100 + i), `Page ${100 + i}`]);
    linkedInPages[3] = ["103", null];
    const { result } = await connect("linkedin-pages");
    expect(result.get("connected")).toBe("linkedin_pages");
    expect(result.get("count")).toBe("11");
    const rows = await accounts();
    expect(rows).toHaveLength(11);
    const [first] = rows;
    if (!first) throw new Error("no account");
    expect(first).toMatchObject({
      platform: "LINKEDIN",
      connectionMethod: "LINKEDIN_PAGE",
      refreshStrategy: "REQUIRES_RECONNECT",
      accountName: "Page 100",
    });
    expect(first.tokenExpiresAt).not.toBeNull();
    expect(decrypt(first.encryptedAccessToken, first.keyVersion)).toBe(`token-${RUN}`);
    expect(authorUrn(first)).toBe("urn:li:organization:100");
  });

  test("a Page and a profile with the same id stay separate accounts", async () => {
    linkedInPages = [["42", "Acme"]];
    await prisma.connectedAccount.create({
      data: {
        workspaceId,
        platform: "LINKEDIN",
        platformAccountId: "42",
        accountName: "Zed",
        connectionMethod: "LINKEDIN_LOGIN",
        encryptedAccessToken: "profile-token",
        keyVersion: 1,
        refreshStrategy: "REQUIRES_RECONNECT",
      },
    });
    await connect("linkedin-pages");
    const [page, profile] = await accounts();
    expect(page && authorUrn(page)).toBe("urn:li:organization:42");
    expect(profile && authorUrn(profile)).toBe("urn:li:person:42");
    expect(profile?.encryptedAccessToken).toBe("profile-token");
  });

  test("reconnecting updates the same row", async () => {
    linkedInPages = [["1", "Acme"]];
    await connect("linkedin-pages");
    const [before] = await accounts();
    await prisma.connectedAccount.updateMany({
      where: { workspaceId },
      data: { disconnectedAt: new Date(), encryptedAccessToken: "", tokenExpiresAt: null },
    });
    linkedInPages = [["1", "Acme Inc"]];
    await connect("linkedin-pages");
    const rows = await accounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: before?.id,
      accountName: "Acme Inc",
      disconnectedAt: null,
    });
    expect(rows[0]?.encryptedAccessToken).not.toBe("");
  });

  test("says so when the member administers no Pages", async () => {
    const { result } = await connect("linkedin-pages");
    expect(result.get("error")).toBe("linkedin_pages_connect_no_pages");
    expect(await accounts()).toHaveLength(0);
  });

  test("a LinkedIn error is a failure, not 'no Pages'", async () => {
    pagesStatus = 403;
    const { result } = await connect("linkedin-pages");
    expect(result.get("error")).toBe("linkedin_pages_connect_failed");
  });
});
