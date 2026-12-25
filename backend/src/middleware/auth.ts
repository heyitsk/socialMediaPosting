import { trace } from "@opentelemetry/api";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Actor } from "../db/audit";
import { getActiveStaff } from "../db/staff";
import { type EffectiveRole, getRole } from "../db/workspaces";
import { readSignedInUser } from "../lib/signed-in-user";

export type AuthEnv = { Variables: { userId: string } };
export type AdminEnv = { Variables: { userId: string; actor: Actor } };
export type WorkspaceEnv = {
  Variables: { userId: string; workspaceId: string; role: EffectiveRole };
};

export const requireAuth = createMiddleware<AuthEnv>(async (c, next) => {
  const userId = await readSignedInUser(c);
  if (!userId) {
    throw new HTTPException(401, { message: "Not signed in" });
  }
  c.set("userId", userId);
  // Span attributes only — never metric labels (websitePlan.md §14.6).
  trace.getActiveSpan()?.setAttribute("enduser.id", userId);
  await next();
});

// Everything under /api/admin, after requireAuth. Looked up per request, so
// removing someone from the staff works on their next click. 404, not 403:
// customers have no reason to know the admin API exists.
export const requireStaff = createMiddleware<AdminEnv>(async (c, next) => {
  const actor = await getActiveStaff(c.var.userId);
  if (!actor) throw new HTTPException(404, { message: "Not found" });
  c.set("actor", actor);
  await next();
});

// Runs after requireStaff.
export const requireAdmin = createMiddleware<AdminEnv>(async (c, next) => {
  if (c.var.actor.role !== "ADMIN") {
    throw new HTTPException(403, { message: "Only an admin can do that" });
  }
  await next();
});

// Tenant isolation for everything under /api/workspaces/:workspaceId. Runs
// after requireAuth. Non-members (and everyone, once the workspace is
// soft-deleted) get 404, not 403, so workspace ids can't be probed for
// existence. Every query below it must still filter by c.var.workspaceId —
// this only proves membership.
export const requireWorkspace = createMiddleware<WorkspaceEnv>(async (c, next) => {
  const workspaceId = c.req.param("workspaceId");
  const role = workspaceId ? await getRole(c.var.userId, workspaceId) : null;
  if (!workspaceId || !role) {
    throw new HTTPException(404, { message: "Workspace not found" });
  }
  c.set("workspaceId", workspaceId);
  c.set("role", role);
  trace.getActiveSpan()?.setAttribute("smposting.workspace_id", workspaceId);
  await next();
});

// Runs after requireWorkspace. 403, not 404 — the caller is already a member,
// so there's nothing left to hide.
export function requireRole(...allowed: EffectiveRole[]) {
  return createMiddleware<WorkspaceEnv>(async (c, next) => {
    if (!allowed.includes(c.var.role)) {
      throw new HTTPException(403, { message: "Your role in this workspace can't do that" });
    }
    await next();
  });
}
