import type { Prisma } from "@prisma/client";
import { HTTPException } from "hono/http-exception";
import { type Actor, type AuditAction, writeAudit } from "../db/audit";
import { prisma } from "../db/client";
import { logger } from "../lib/logger";
import { destroyAllSessions } from "../lib/session";
import { removePublishJob } from "../queue/publish-queue";
import { markUnsentCancelled } from "./post-groups";
import { releaseSlot } from "./posting-limits";

type Tx = Prisma.TransactionClient;

// Revoking locks a person out of the whole platform and stops everything of
// theirs that hasn't been sent, in every workspace. The workspaces themselves,
// other members and other people's posts are untouched.
//
// The guarantee is users.revoked_at, which three gates read: sign-in
// (db/users.ts), every signed-in request (lib/signed-in-user.ts) and the
// publish worker just before sending. Deleting sessions and cancelling posts
// is cleanup. It runs after the commit and is safe to run again.

export interface CleanupResult {
  cancelledPosts: number;
  // False if part of it failed. The lockout holds regardless.
  complete: boolean;
}

// Every change to a user's revocation or staff access takes this lock first,
// so a read-then-write below can't interleave with another click.
export async function lockUser(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUnique({
    where: { id: userId },
    include: { staffMember: true },
  });
  if (!user) throw new HTTPException(404, { message: "User not found" });
  return user;
}

export async function revokeUser(
  actor: Actor,
  userId: string,
  reason: string,
): Promise<CleanupResult> {
  await prisma.$transaction(async (tx) => {
    const user = await lockUser(tx, userId);
    const staff = user.staffMember;
    if (staff?.acceptedAt && !staff.removedAt) {
      if (staff.role === "ADMIN") {
        throw new HTTPException(403, { message: "An admin's account can't be revoked" });
      }
      throw actor.role === "ADMIN"
        ? new HTTPException(409, {
            message: "They're on the staff — remove them on the Staff page instead",
          })
        : new HTTPException(403, { message: "Only an admin can revoke a staff member" });
    }

    let action: AuditAction;
    if (!user.revokedAt) action = "user.revoke";
    else if (user.revokedByRole === "STAFF" && actor.role === "ADMIN")
      action = "user.revoke_upgrade";
    else action = "user.revoke_rerun";

    // A rerun changes nothing: otherwise staff could click Revoke on an
    // admin's revoke to turn it into their own, then undo it.
    if (action !== "user.revoke_rerun") await markRevoked(tx, actor, userId, reason);
    await writeAudit(tx, actor, {
      action,
      targetUserId: userId,
      targetEmail: user.email,
      reason,
    });
  });
  return cleanUpRevokedUser(userId);
}

export async function markRevoked(
  tx: Tx,
  actor: Actor,
  userId: string,
  reason: string,
): Promise<void> {
  await tx.user.update({
    where: { id: userId },
    data: {
      revokedAt: new Date(),
      revokedByUserId: actor.userId,
      revokedByRole: actor.role,
      revokeReason: reason,
    },
  });
}

export async function clearRevoked(tx: Tx, userId: string): Promise<void> {
  await tx.user.update({
    where: { id: userId },
    data: { revokedAt: null, revokedByUserId: null, revokedByRole: null, revokeReason: null },
  });
}

// Restores sign-in only. Cancelled posts stay cancelled: their times may have
// passed.
export async function unrevokeUser(actor: Actor, userId: string, reason?: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const user = await lockUser(tx, userId);
    if (!user.revokedAt) throw new HTTPException(409, { message: "This user isn't revoked" });
    if (user.revokedByRole === "ADMIN" && actor.role !== "ADMIN") {
      throw new HTTPException(403, {
        message: "An admin revoked this user, so only an admin can undo it",
      });
    }
    await clearRevoked(tx, userId);
    await writeAudit(tx, actor, {
      action: "user.unrevoke",
      targetUserId: userId,
      targetEmail: user.email,
      reason,
    });
  });
}

// Never throws: by now the revoke is committed, so a failure here is reported
// rather than making it look as if nothing happened.
export async function cleanUpRevokedUser(userId: string): Promise<CleanupResult> {
  const [sessions, posts] = await Promise.allSettled([
    destroyAllSessions(userId),
    cancelUnsentPosts(userId),
  ]);
  for (const result of [sessions, posts]) {
    if (result.status === "rejected") {
      logger.error({ userId, err: result.reason }, "revoke cleanup failed");
    }
  }
  return {
    cancelledPosts: posts.status === "fulfilled" ? posts.value : 0,
    complete: sessions.status === "fulfilled" && posts.status === "fulfilled",
  };
}

async function cancelUnsentPosts(userId: string): Promise<number> {
  const posts = await prisma.post.findMany({
    where: {
      createdByUserId: userId,
      status: { in: ["SCHEDULED", "PROCESSING"] },
      dispatchedAt: null,
    },
    select: { id: true, attempt: true },
  });
  let cancelled = 0;
  for (const post of posts) {
    if (!(await markUnsentCancelled(post.id, post.attempt))) continue;
    cancelled++;
    await releaseSlot(prisma, post.id, post.attempt);
    // Only tidying: a job left behind finds its post cancelled and stops.
    await removePublishJob(post.id, post.attempt).catch((err: unknown) =>
      logger.warn({ postId: post.id, err }, "couldn't remove a cancelled post's job"),
    );
  }
  return cancelled;
}
