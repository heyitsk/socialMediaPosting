import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Prisma } from "@prisma/client";
import { HTTPException } from "hono/http-exception";
import { prisma } from "../db/client";
import { usersWithSession } from "../lib/session";
import { type AdminEnv, requireAdmin } from "../middleware/auth";
import { inviteStaff, removeStaff } from "../service/staff";
import { revokeUser, unrevokeUser } from "../service/user-revocation";
import { nullablePlatformRoleSchema, platformRoleSchema } from "./platform-role";
import { platformSchema } from "./post-schemas";
import { listWorkspaceLimits, postingLimitSchema } from "./posting-limits";
import { workspaceRoleSchema } from "./workspaces";

// The platform's own admin pages, mounted behind requireAuth + requireStaff
// (app.ts). Unlike everything under /api/workspaces these queries cross
// tenants, so they always `select`: a connected account's token columns must
// never be loaded here.

const PAGE_SIZE = 50;

const listQuerySchema = z.object({
  q: z.string().trim().max(200).default(""),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const reasonBodySchema = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .openapi("AdminReasonBody");
const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });

const personSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    avatarUrl: z.string().nullable(),
  })
  .openapi("AdminPerson");
const personSelect = { id: true, name: true, email: true, avatarUrl: true } as const;

const overviewSchema = z
  .object({
    users: z.number(),
    // Have a session used in the last 7 days.
    signedInUsers: z.number(),
    revokedUsers: z.number(),
    workspaces: z.number(),
    connectedAccounts: z.number(),
  })
  .openapi("AdminOverview");

const adminUserSchema = personSchema
  .extend({
    createdAt: z.iso.datetime(),
    lastLoginAt: z.iso.datetime().nullable(),
    signedIn: z.boolean(),
    // Set for admins and current staff.
    platformRole: nullablePlatformRoleSchema,
    revocation: z
      .object({
        at: z.iso.datetime(),
        byRole: platformRoleSchema,
        byEmail: z.string().nullable(),
        reason: z.string(),
      })
      .nullable(),
    workspaces: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        isPersonal: z.boolean(),
        role: workspaceRoleSchema,
      }),
    ),
  })
  .openapi("AdminUser");

const adminWorkspaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    isPersonal: z.boolean(),
    createdAt: z.iso.datetime(),
    owner: personSchema,
    memberCount: z.number(),
    // One entry per connected account, so a platform can repeat.
    platforms: z.array(platformSchema),
  })
  .openapi("AdminWorkspace");

const adminWorkspaceDetailSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    isPersonal: z.boolean(),
    createdAt: z.iso.datetime(),
    members: z.array(
      personSchema.extend({
        role: workspaceRoleSchema,
        joinedAt: z.iso.datetime(),
        revoked: z.boolean(),
      }),
    ),
    accounts: z.array(
      z.object({
        id: z.string(),
        platform: platformSchema,
        accountName: z.string(),
      }),
    ),
    // By connectedAccountId. None for platforms we can't post to yet.
    limits: z.array(postingLimitSchema),
  })
  .openapi("AdminWorkspaceDetail");

const cleanupSchema = z
  .object({
    cancelledPosts: z.number(),
    // False: they're locked out, but signing them out or cancelling posts
    // partly failed. Revoking again finishes it.
    complete: z.boolean(),
  })
  .openapi("AdminCleanupResult");

const staffSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    role: platformRoleSchema,
    status: z.enum(["ACTIVE", "INVITED", "EXPIRED", "REMOVED"]),
    invitedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    acceptedAt: z.iso.datetime().nullable(),
    removedAt: z.iso.datetime().nullable(),
  })
  .openapi("StaffMember");

const auditLogSchema = z
  .object({
    id: z.string(),
    actorEmail: z.string(),
    actorRole: platformRoleSchema,
    action: z.string(),
    targetEmail: z.string(),
    reason: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .openapi("AdminAuditLog");

const getOverview = createRoute({
  method: "get",
  path: "/overview",
  tags: ["Admin"],
  summary: "Platform totals (staff)",
  responses: { 200: { description: "Totals", content: json(overviewSchema) } },
});

const listUsers = createRoute({
  method: "get",
  path: "/users",
  tags: ["Admin"],
  summary: "Every user with their workspaces, newest sign-in first (staff)",
  request: {
    query: listQuerySchema.extend({ status: z.enum(["all", "revoked"]).default("all") }),
  },
  responses: {
    200: {
      description: `Up to ${PAGE_SIZE} per page`,
      content: json(z.object({ users: z.array(adminUserSchema), total: z.number() })),
    },
  },
});

const userParamsSchema = z.object({ userId: z.string() });

const revoke = createRoute({
  method: "post",
  path: "/users/{userId}/revoke",
  tags: ["Admin"],
  summary: "Lock a user out of the platform (staff)",
  description:
    "Signs them out everywhere, blocks sign-in and cancels their unsent posts in every workspace. Workspaces and other members are unaffected. Safe to repeat: it re-runs the cleanup, and an admin repeating a staff revoke makes it one only an admin can undo.",
  request: {
    params: userParamsSchema,
    body: { content: json(reasonBodySchema), required: true },
  },
  responses: {
    200: { description: "Revoked", content: json(cleanupSchema) },
    403: { description: "Target is an admin, or is staff and the caller isn't an admin" },
    404: { description: "No such user" },
    409: { description: "Target is staff: remove them from the staff instead" },
  },
});

const unrevoke = createRoute({
  method: "post",
  path: "/users/{userId}/unrevoke",
  tags: ["Admin"],
  summary: "Let a revoked user sign in again (staff; admin if an admin revoked them)",
  description: "Posts cancelled by the revoke stay cancelled.",
  request: { params: userParamsSchema },
  responses: {
    204: { description: "Un-revoked" },
    403: { description: "An admin revoked them and the caller isn't one" },
    404: { description: "No such user" },
    409: { description: "Not revoked" },
  },
});

const listWorkspaces = createRoute({
  method: "get",
  path: "/workspaces",
  tags: ["Admin"],
  summary: "Every workspace, newest first (staff)",
  request: { query: listQuerySchema },
  responses: {
    200: {
      description: `Up to ${PAGE_SIZE} per page`,
      content: json(z.object({ workspaces: z.array(adminWorkspaceSchema), total: z.number() })),
    },
  },
});

const getWorkspace = createRoute({
  method: "get",
  path: "/workspaces/{workspaceId}",
  tags: ["Admin"],
  summary: "A workspace's members, connected accounts and posting limits (staff)",
  request: { params: z.object({ workspaceId: z.string() }) },
  responses: {
    200: { description: "The workspace", content: json(adminWorkspaceDetailSchema) },
    404: { description: "No such workspace" },
  },
});

const listStaff = createRoute({
  method: "get",
  path: "/staff",
  tags: ["Admin"],
  summary: "Admins and staff, including removed ones (admin only)",
  middleware: [requireAdmin] as const,
  responses: {
    200: { description: "Admins first", content: json(z.array(staffSchema)) },
    403: { description: "Not an admin" },
  },
});

const addStaff = createRoute({
  method: "post",
  path: "/staff",
  tags: ["Admin"],
  summary: "Invite or rehire a staff member by email (admin only)",
  description:
    "Access starts at once if the email has an account (`added`), otherwise when they sign in with Google using it within 7 days (`invited`). No email is sent. Rehiring also un-revokes their account.",
  middleware: [requireAdmin] as const,
  request: {
    body: {
      content: json(
        z.object({ email: z.string().trim().toLowerCase().pipe(z.email()) }).openapi("StaffInvite"),
      ),
      required: true,
    },
  },
  responses: {
    201: {
      description: "Added or invited",
      content: json(z.object({ status: z.enum(["added", "invited"]) })),
    },
    403: { description: "Not an admin" },
    409: { description: "Already has access, or is a revoked customer" },
  },
});

const fireStaff = createRoute({
  method: "post",
  path: "/staff/{staffId}/remove",
  tags: ["Admin"],
  summary: "Remove a staff member and revoke their account (admin only)",
  description: "For an invite nobody has accepted, just withdraws it.",
  middleware: [requireAdmin] as const,
  request: {
    params: z.object({ staffId: z.string() }),
    body: { content: json(reasonBodySchema), required: true },
  },
  responses: {
    200: { description: "Removed", content: json(cleanupSchema) },
    403: { description: "Not an admin, or the target is one" },
    404: { description: "No such staff member" },
    409: { description: "Already removed" },
  },
});

const listAuditLogs = createRoute({
  method: "get",
  path: "/audit-logs",
  tags: ["Admin"],
  summary: "What admins and staff did, newest first (admin only)",
  middleware: [requireAdmin] as const,
  request: { query: listQuerySchema },
  responses: {
    200: {
      description: `Up to ${PAGE_SIZE} per page. q matches the actor's or target's email.`,
      content: json(z.object({ entries: z.array(auditLogSchema), total: z.number() })),
    },
    403: { description: "Not an admin" },
  },
});

const pageArgs = (page: number) => ({ take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE });
const contains = (q: string) => ({ contains: q, mode: "insensitive" as const });

function staffStatus(row: { acceptedAt: Date | null; removedAt: Date | null; expiresAt: Date }) {
  if (row.removedAt) return "REMOVED" as const;
  if (row.acceptedAt) return "ACTIVE" as const;
  return row.expiresAt > new Date() ? ("INVITED" as const) : ("EXPIRED" as const);
}

export const adminRoute = new OpenAPIHono<AdminEnv>()
  .openapi(getOverview, async (c) => {
    const [users, revokedUsers, workspaces, connectedAccounts] = await Promise.all([
      prisma.user.findMany({ select: { id: true } }),
      prisma.user.count({ where: { revokedAt: { not: null } } }),
      prisma.workspace.count({ where: { deletedAt: null } }),
      prisma.connectedAccount.count({
        where: { disconnectedAt: null, workspace: { deletedAt: null } },
      }),
    ]);
    const signedIn = await usersWithSession(users.map((user) => user.id));
    return c.json(
      {
        users: users.length,
        signedInUsers: signedIn.size,
        revokedUsers,
        workspaces,
        connectedAccounts,
      },
      200,
    );
  })
  .openapi(listUsers, async (c) => {
    const { q, page, status } = c.req.valid("query");
    const where: Prisma.UserWhereInput = {
      ...(q && { OR: [{ name: contains(q) }, { email: contains(q) }] }),
      ...(status === "revoked" && { revokedAt: { not: null } }),
    };
    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        orderBy: [{ lastLoginAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
        ...pageArgs(page),
        select: {
          ...personSelect,
          createdAt: true,
          lastLoginAt: true,
          revokedAt: true,
          revokedByRole: true,
          revokeReason: true,
          revokedBy: { select: { email: true } },
          staffMember: { select: { role: true, acceptedAt: true, removedAt: true } },
          memberships: {
            where: { workspace: { deletedAt: null } },
            orderBy: { createdAt: "asc" },
            select: {
              role: true,
              workspace: { select: { id: true, name: true, isPersonal: true, ownerUserId: true } },
            },
          },
        },
      }),
    ]);
    const signedIn = await usersWithSession(users.map((user) => user.id));
    return c.json(
      {
        total,
        users: users.map((user) => {
          const staff = user.staffMember;
          return {
            id: user.id,
            name: user.name,
            email: user.email,
            avatarUrl: user.avatarUrl,
            createdAt: user.createdAt.toISOString(),
            lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
            signedIn: signedIn.has(user.id) && !user.revokedAt,
            platformRole: staff?.acceptedAt && !staff.removedAt ? staff.role : null,
            revocation:
              user.revokedAt && user.revokedByRole
                ? {
                    at: user.revokedAt.toISOString(),
                    byRole: user.revokedByRole,
                    byEmail: user.revokedBy?.email ?? null,
                    reason: user.revokeReason ?? "",
                  }
                : null,
            workspaces: user.memberships.map(({ role, workspace }) => ({
              id: workspace.id,
              name: workspace.name,
              isPersonal: workspace.isPersonal,
              role: workspace.ownerUserId === user.id ? ("OWNER" as const) : role,
            })),
          };
        }),
      },
      200,
    );
  })
  .openapi(revoke, async (c) => {
    const { userId } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    return c.json(await revokeUser(c.var.actor, userId, reason), 200);
  })
  .openapi(unrevoke, async (c) => {
    await unrevokeUser(c.var.actor, c.req.valid("param").userId);
    return c.body(null, 204);
  })
  .openapi(listWorkspaces, async (c) => {
    const { q, page } = c.req.valid("query");
    const where: Prisma.WorkspaceWhereInput = {
      deletedAt: null,
      ...(q && {
        OR: [
          { name: contains(q) },
          { owner: { name: contains(q) } },
          { owner: { email: contains(q) } },
        ],
      }),
    };
    const [total, workspaces] = await Promise.all([
      prisma.workspace.count({ where }),
      prisma.workspace.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        ...pageArgs(page),
        select: {
          id: true,
          name: true,
          isPersonal: true,
          createdAt: true,
          owner: { select: personSelect },
          connectedAccounts: {
            where: { disconnectedAt: null },
            orderBy: { platform: "asc" },
            select: { platform: true },
          },
          _count: { select: { memberships: true } },
        },
      }),
    ]);
    return c.json(
      {
        total,
        workspaces: workspaces.map(({ _count, connectedAccounts, createdAt, ...workspace }) => ({
          ...workspace,
          createdAt: createdAt.toISOString(),
          memberCount: _count.memberships,
          platforms: connectedAccounts.map((account) => account.platform),
        })),
      },
      200,
    );
  })
  .openapi(getWorkspace, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, deletedAt: null },
      select: {
        id: true,
        name: true,
        isPersonal: true,
        createdAt: true,
        ownerUserId: true,
        memberships: {
          orderBy: { createdAt: "asc" },
          select: {
            role: true,
            createdAt: true,
            user: { select: { ...personSelect, revokedAt: true } },
          },
        },
        connectedAccounts: {
          where: { disconnectedAt: null },
          orderBy: [{ platform: "asc" }, { accountName: "asc" }],
          select: { id: true, platform: true, accountName: true },
        },
      },
    });
    if (!workspace) throw new HTTPException(404, { message: "Workspace not found" });

    return c.json(
      {
        id: workspace.id,
        name: workspace.name,
        isPersonal: workspace.isPersonal,
        createdAt: workspace.createdAt.toISOString(),
        members: workspace.memberships.map(({ role, createdAt, user }) => ({
          id: user.id,
          name: user.name,
          email: user.email,
          avatarUrl: user.avatarUrl,
          role: user.id === workspace.ownerUserId ? ("OWNER" as const) : role,
          joinedAt: createdAt.toISOString(),
          revoked: user.revokedAt !== null,
        })),
        accounts: workspace.connectedAccounts,
        limits: await listWorkspaceLimits(workspaceId),
      },
      200,
    );
  })
  .openapi(listStaff, async (c) => {
    const rows = await prisma.staffMember.findMany({
      orderBy: [{ role: "asc" }, { invitedAt: "asc" }],
      include: { user: { select: { name: true, avatarUrl: true } } },
    });
    return c.json(
      rows.map((row) => ({
        id: row.id,
        email: row.email,
        name: row.user?.name ?? null,
        avatarUrl: row.user?.avatarUrl ?? null,
        role: row.role,
        status: staffStatus(row),
        invitedAt: row.invitedAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        acceptedAt: row.acceptedAt?.toISOString() ?? null,
        removedAt: row.removedAt?.toISOString() ?? null,
      })),
      200,
    );
  })
  .openapi(addStaff, async (c) => {
    const status = await inviteStaff(c.var.actor, c.req.valid("json").email);
    return c.json({ status }, 201);
  })
  .openapi(fireStaff, async (c) => {
    const { staffId } = c.req.valid("param");
    return c.json(await removeStaff(c.var.actor, staffId, c.req.valid("json").reason), 200);
  })
  .openapi(listAuditLogs, async (c) => {
    const { q, page } = c.req.valid("query");
    const where: Prisma.AdminAuditLogWhereInput = q
      ? { OR: [{ actorEmail: contains(q) }, { targetEmail: contains(q) }] }
      : {};
    const [total, entries] = await Promise.all([
      prisma.adminAuditLog.count({ where }),
      prisma.adminAuditLog.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        ...pageArgs(page),
        select: {
          id: true,
          actorEmail: true,
          actorRole: true,
          action: true,
          targetEmail: true,
          reason: true,
          createdAt: true,
        },
      }),
    ]);
    return c.json(
      {
        total,
        entries: entries.map((entry) => ({ ...entry, createdAt: entry.createdAt.toISOString() })),
      },
      200,
    );
  });
