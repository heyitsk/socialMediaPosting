import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { PlatformRole, PostStatus } from "@prisma/client";
import type { Job } from "bullmq";
import type { PublishJobData } from "../queue/publish-queue";

// Admin access and account revocation, through the real app with real sessions,
// against the dev database and Redis. Queues and n8n are replaced (same as
// post-groups.limits.test.ts) so nothing is queued or sent: a post that gets
// as far as n8n shows up as FAILED with dispatchedAt set.
mock.module("../queue/publish-queue", () => ({
  PUBLISH_QUEUE: "post-publish-test",
  publishJobId: (postId: string, attempt: number) => `publish-${postId}-${attempt}`,
  enqueuePublish: async () => {},
  enqueueCallbackDeadline: async () => {},
  removePublishJob: async () => true,
  hasPendingPublishJob: async () => false,
  callbackDeadlineMs: () => 0,
}));
mock.module("../service/n8n", () => ({
  dispatchPost: async () => {
    throw new Error("n8n must not be called in tests");
  },
}));

const { app } = await import("../app");
const { prisma } = await import("../db/client");
const { AccountRevokedError, upsertUserFromGoogle } = await import("../db/users");
const { env } = await import("../lib/env");
const { redis } = await import("../lib/redis");
const { publish } = await import("../queue/publish-worker");

const RUN = crypto.randomUUID().slice(0, 8);
const mail = (name: string) => `${name}-${RUN}@admin-test.invalid`;
const identity = (name: string) => ({
  sub: `sub-${name}-${RUN}`,
  email: mail(name),
  name,
  avatarUrl: null,
});
const signUp = (name: string) => upsertUserFromGoogle(identity(name));

async function newSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  await redis.set(`session:${hash}`, JSON.stringify({ userId, createdAt: Date.now() }), "EX", 300);
  await redis.sadd(`user-sessions:${userId}`, hash);
  await redis.expire(`user-sessions:${userId}`, 300);
  return `__Host-sid=${token}`;
}

async function call(cookie: string | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      // Browsers send it on every POST; the CSRF check needs it.
      origin: env.FRONTEND_URL,
      ...(cookie && { cookie }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: each test knows its route's shape
  return { status: res.status, body: (text ? safeJson(text) : null) as any };
}
function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const ids: Record<"admin" | "rahul" | "asha" | "priya" | "member", string> = {
  admin: "",
  rahul: "",
  asha: "",
  priya: "",
  member: "",
};
type Name = keyof typeof ids;
const as = (name: Name) => newSession(ids[name]);
const userRow = (name: Name) => prisma.user.findUniqueOrThrow({ where: { id: ids[name] } });
const revoke = async (by: Name, target: Name, reason = "spam") =>
  call(await as(by), "POST", `/admin/users/${ids[target]}/revoke`, { reason });
const unrevoke = async (by: Name, target: Name) =>
  call(await as(by), "POST", `/admin/users/${ids[target]}/unrevoke`);
const actions = async (name: Name) =>
  (
    await prisma.adminAuditLog.findMany({
      where: { targetUserId: ids[name] },
      orderBy: { createdAt: "asc" },
    })
  ).map((entry) => entry.action);

async function setStaff(name: Name, role: PlatformRole) {
  const fields = {
    role,
    userId: ids[name],
    expiresAt: new Date(),
    acceptedAt: new Date(),
    removedAt: null,
  };
  await prisma.staffMember.upsert({
    where: { email: mail(name) },
    create: { email: mail(name), ...fields },
    update: fields,
  });
}

let workspaceId = "";
let accountId = "";

async function newPost(author: Name, status: PostStatus, dispatchedAt: Date | null = null) {
  const scheduledFor = status === "SCHEDULED" ? new Date(Date.now() + 3_600_000) : null;
  const shared = { workspaceId, createdByUserId: ids[author], caption: "t", mediaUrls: [], status };
  const group = await prisma.postGroup.create({
    data: {
      ...shared,
      contentKind: "TEXT",
      idempotencyKey: crypto.randomUUID(),
      scheduledFor,
    },
  });
  return prisma.post.create({
    data: {
      ...shared,
      groupId: group.id,
      connectedAccountId: accountId,
      mediaType: "TEXT",
      scheduledFor,
      dispatchedAt,
      dispatchSlots: {
        create: {
          platform: "FACEBOOK",
          platformAccountId: `admin-test-${RUN}`,
          attempt: 1,
          cost: 1,
          slotAt: scheduledFor ?? new Date(),
          contentHash: crypto.randomUUID(),
        },
      },
    },
  });
}
const postRow = (id: string) =>
  prisma.post.findUniqueOrThrow({
    where: { id },
    include: { dispatchSlots: true, group: true },
  });
const runJob = (postId: string) =>
  publish({ data: { postId, attempt: 1 } } as unknown as Job<PublishJobData>);

beforeAll(async () => {
  for (const name of Object.keys(ids) as Name[]) ids[name] = (await signUp(name)).id;
  const workspace = await prisma.workspace.create({
    data: {
      name: `admin-test-${RUN}`,
      ownerUserId: ids.priya,
      memberships: { create: [{ userId: ids.priya }, { userId: ids.member }] },
    },
  });
  workspaceId = workspace.id;
  const account = await prisma.connectedAccount.create({
    data: {
      workspaceId,
      platform: "FACEBOOK",
      accountName: "admin test page",
      platformAccountId: `admin-test-${RUN}`,
      encryptedAccessToken: "SECRET-TOKEN",
      keyVersion: 1,
      refreshStrategy: "NONE",
    },
  });
  accountId = account.id;
});

beforeEach(async () => {
  const userIds = Object.values(ids);
  await prisma.user.updateMany({
    where: { id: { in: userIds } },
    data: { revokedAt: null, revokedByUserId: null, revokedByRole: null, revokeReason: null },
  });
  await prisma.staffMember.deleteMany({
    where: { email: { endsWith: `${RUN}@admin-test.invalid` } },
  });
  await prisma.adminAuditLog.deleteMany({ where: { targetEmail: { contains: RUN } } });
  await setStaff("admin", "ADMIN");
  await setStaff("rahul", "STAFF");
  await setStaff("asha", "STAFF");
});

afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { email: { endsWith: `${RUN}@admin-test.invalid` } },
    select: { id: true },
  });
  const userIds = users.map((user) => user.id);
  const mine = { workspace: { ownerUserId: { in: userIds } } };
  await prisma.adminAuditLog.deleteMany({ where: { targetEmail: { contains: RUN } } });
  await prisma.staffMember.deleteMany({
    where: { email: { endsWith: `${RUN}@admin-test.invalid` } },
  });
  await prisma.dispatchSlot.deleteMany({ where: { post: mine } });
  await prisma.postLog.deleteMany({ where: { post: mine } });
  await prisma.post.deleteMany({ where: mine });
  await prisma.postGroup.deleteMany({ where: mine });
  await prisma.connectedAccount.deleteMany({ where: mine });
  await prisma.workspace.deleteMany({ where: { ownerUserId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  for (const id of userIds) {
    const hashes = await redis.smembers(`user-sessions:${id}`);
    await redis.del(`user-sessions:${id}`, ...hashes.map((hash) => `session:${hash}`));
  }
});

describe("who can reach the admin API", () => {
  // Every admin route in the app, so one added later without a rule fails here.
  const ADMIN_ONLY = [
    "GET /api/admin/staff",
    "POST /api/admin/staff",
    "POST /api/admin/staff/:staffId/remove",
    "GET /api/admin/audit-logs",
  ];
  const STAFF_TOO = [
    "GET /api/admin/overview",
    "GET /api/admin/users",
    "POST /api/admin/users/:userId/revoke",
    "POST /api/admin/users/:userId/unrevoke",
    "GET /api/admin/workspaces",
    "GET /api/admin/workspaces/:workspaceId",
  ];
  const routes = [
    ...new Set(
      app.routes
        .filter((route) => route.path.startsWith("/api/admin/") && route.method !== "ALL")
        .map((route) => `${route.method} ${route.path}`),
    ),
  ];

  test("every admin route is listed above", () => {
    expect(routes.sort()).toEqual([...ADMIN_ONLY, ...STAFF_TOO].sort());
  });

  const body = (method: string, path: string) =>
    method === "GET" || path.endsWith("/unrevoke")
      ? undefined
      : path.endsWith("/staff")
        ? { email: mail("nobody") }
        : { reason: "x" };
  const hit = (cookie: string | null, route: string) => {
    const [method = "", path = ""] = route.split(" ");
    const url = path.replace("/api", "").replace(/:\w+/, "missing");
    return call(cookie, method, url, body(method, path));
  };

  test("signed out gets 401 and customers get 404 everywhere", async () => {
    const customer = await as("priya");
    for (const route of routes) {
      expect([route, (await hit(null, route)).status]).toEqual([route, 401]);
      const res = await hit(customer, route);
      expect([route, res.status, res.body.error]).toEqual([route, 404, "Not found"]);
    }
  });

  test("staff get 403 on admin-only routes and pass the rest", async () => {
    const staff = await as("rahul");
    for (const route of ADMIN_ONLY) {
      expect([route, (await hit(staff, route)).status]).toEqual([route, 403]);
    }
    for (const route of STAFF_TOO) {
      expect([route, (await hit(staff, route)).status]).not.toEqual([route, 403]);
    }
  });
});

describe("revoking", () => {
  test("locks the user out at sign-in and on requests, even with a session made afterwards", async () => {
    const before = await as("priya");
    expect((await call(before, "GET", "/me")).status).toBe(200);
    expect((await revoke("rahul", "priya")).status).toBe(200);

    expect((await call(before, "GET", "/me")).status).toBe(401);
    // A login in flight during the revoke creates its session after the cleanup.
    const late = await as("priya");
    expect((await call(late, "GET", "/me")).status).toBe(401);
    expect((await call(late, "GET", `/workspaces/${workspaceId}/post-groups`)).status).toBe(401);
    expect(signUp("priya")).rejects.toBeInstanceOf(AccountRevokedError);
  });

  test("cancels only their unsent posts and frees the slots", async () => {
    const scheduled = await newPost("priya", "SCHEDULED");
    const waiting = await newPost("priya", "PROCESSING");
    const sent = await newPost("priya", "PROCESSING", new Date());
    const other = await newPost("member", "SCHEDULED");

    const res = await revoke("rahul", "priya");
    expect(res.body).toEqual({ cancelledPosts: 2, complete: true });
    for (const post of [scheduled, waiting]) {
      const row = await postRow(post.id);
      expect([row.status, row.group.status]).toEqual(["CANCELLED", "CANCELLED"]);
      expect(row.dispatchSlots[0]?.releasedAt).not.toBeNull();
    }
    expect((await postRow(sent.id)).status).toBe("PROCESSING");
    expect((await postRow(other.id)).status).toBe("SCHEDULED");
    expect(
      (await call(await as("member"), "GET", `/workspaces/${workspaceId}/post-groups`)).status,
    ).toBe(200);
  });

  test("a post saved after the cleanup is stopped by the publish worker", async () => {
    await revoke("rahul", "priya");
    const late = await newPost("priya", "PROCESSING");
    await runJob(late.id);
    const row = await postRow(late.id);
    expect([row.status, row.dispatchedAt]).toEqual(["CANCELLED", null]);

    // Control: the same job does reach n8n when the author isn't revoked.
    const allowed = await newPost("member", "PROCESSING");
    await runJob(allowed.id);
    expect((await postRow(allowed.id)).dispatchedAt).not.toBeNull();
  });

  test("staff can't revoke admins, other staff or themselves", async () => {
    for (const target of ["admin", "asha", "rahul"] as const) {
      expect((await revoke("rahul", target)).status).toBe(403);
      expect((await userRow(target)).revokedAt).toBeNull();
    }
    expect((await revoke("admin", "admin")).status).toBe(403);
    expect((await revoke("admin", "rahul")).status).toBe(409);
  });

  test("staff can undo a staff revoke but never an admin's", async () => {
    await revoke("rahul", "priya");
    expect((await unrevoke("asha", "priya")).status).toBe(204);
    await signUp("priya");

    await revoke("rahul", "priya");
    await revoke("admin", "priya", "confirmed");
    expect((await unrevoke("asha", "priya")).status).toBe(403);

    // Revoking again must not turn the admin's revoke into a staff one.
    expect((await revoke("asha", "priya", "mine now")).status).toBe(200);
    expect(await userRow("priya")).toMatchObject({
      revokedByRole: "ADMIN",
      revokedByUserId: ids.admin,
      revokeReason: "confirmed",
    });
    expect((await unrevoke("asha", "priya")).status).toBe(403);
    expect((await unrevoke("admin", "priya")).status).toBe(204);
    expect((await unrevoke("admin", "priya")).status).toBe(409);
    expect(await actions("priya")).toEqual([
      "user.revoke",
      "user.unrevoke",
      "user.revoke",
      "user.revoke_upgrade",
      "user.revoke_rerun",
      "user.unrevoke",
    ]);
  });

  test("an admin and a staff member revoking at once always ends as the admin's", async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.all([
        revoke("asha", "priya"),
        revoke("admin", "priya"),
        revoke("rahul", "priya"),
      ]);
      expect((await userRow("priya")).revokedByRole).toBe("ADMIN");
      await unrevoke("admin", "priya");
    }
  });

  test("a revoke needs a reason", async () => {
    expect((await revoke("rahul", "priya", "  ")).status).toBe(400);
  });
});

describe("staff", () => {
  const staffId = async (name: string) =>
    (await prisma.staffMember.findUniqueOrThrow({ where: { email: mail(name) } })).id;
  const fire = async (name: string) =>
    call(await as("admin"), "POST", `/admin/staff/${await staffId(name)}/remove`, {
      reason: "left",
    });
  const invite = async (name: string) =>
    call(await as("admin"), "POST", "/admin/staff", { email: mail(name).toUpperCase() });

  test("firing ends admin access and the account; un-revoking doesn't bring staff access back", async () => {
    expect((await fire("rahul")).status).toBe(200);
    expect((await userRow("rahul")).revokedByRole).toBe("ADMIN");
    expect((await call(await as("rahul"), "GET", "/admin/users")).status).toBe(401);
    expect((await unrevoke("asha", "rahul")).status).toBe(403);
    expect((await fire("rahul")).status).toBe(409);

    expect((await unrevoke("admin", "rahul")).status).toBe(204);
    const cookie = await as("rahul");
    expect((await call(cookie, "GET", "/me")).body.platformRole).toBeNull();
    expect((await call(cookie, "GET", "/admin/users")).status).toBe(404);
  });

  test("rehiring restores both, on the same row", async () => {
    const id = await staffId("rahul");
    await fire("rahul");
    expect((await invite("rahul")).body).toEqual({ status: "added" });
    expect(await staffId("rahul")).toBe(id);
    expect((await call(await as("rahul"), "GET", "/admin/users")).status).toBe(200);
    expect(await actions("rahul")).toEqual(["staff.remove", "staff.rehire"]);
  });

  test("an invite waits for the first sign-in, unless withdrawn or expired", async () => {
    expect((await invite("newbie")).body).toEqual({ status: "invited" });
    const newbie = await signUp("newbie");
    expect((await call(await newSession(newbie.id), "GET", "/me")).body.platformRole).toBe("STAFF");

    await invite("withdrawn");
    expect((await fire("withdrawn")).status).toBe(200);
    const withdrawn = await signUp("withdrawn");
    expect((await call(await newSession(withdrawn.id), "GET", "/me")).body.platformRole).toBeNull();

    await invite("expired");
    await prisma.staffMember.update({
      where: { email: mail("expired") },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await signUp("expired");
    expect((await call(await newSession(expired.id), "GET", "/me")).body.platformRole).toBeNull();
  });

  test("inviting refuses current staff and revoked customers; admins can't be removed", async () => {
    expect((await invite("asha")).status).toBe(409);
    await revoke("rahul", "priya");
    expect((await invite("priya")).status).toBe(409);
    expect((await userRow("priya")).revokedAt).not.toBeNull();
    expect((await fire("admin")).status).toBe(403);
  });
});

describe("reading", () => {
  test("lists users, workspaces and limits without leaking tokens", async () => {
    const cookie = await as("rahul");
    await as("priya");
    const users = await call(cookie, "GET", `/admin/users?q=priya-${RUN}`);
    expect(users.body.total).toBe(1);
    expect(users.body.users[0]).toMatchObject({ signedIn: true, revocation: null });
    expect(users.body.users[0].workspaces).toHaveLength(2);

    const list = await call(cookie, "GET", `/admin/workspaces?q=admin-test-${RUN}`);
    expect(list.body.workspaces[0]).toMatchObject({ memberCount: 2, platforms: ["FACEBOOK"] });

    const detail = await call(cookie, "GET", `/admin/workspaces/${workspaceId}`);
    expect(detail.body.members.map((m: { role: string }) => m.role).sort()).toEqual([
      "MEMBER",
      "OWNER",
    ]);
    expect(detail.body.limits[0].cap).toBeGreaterThan(0);
    expect(JSON.stringify([users.body, list.body, detail.body])).not.toContain("SECRET-TOKEN");

    const overview = await call(cookie, "GET", "/admin/overview");
    expect(overview.body.signedInUsers).toBeGreaterThanOrEqual(2);
  });
});
