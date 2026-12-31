import { Prisma } from "@prisma/client";
import { HTTPException } from "hono/http-exception";
import { type Actor, writeAudit } from "../db/audit";
import { prisma } from "../db/client";
import {
  type CleanupResult,
  cleanUpRevokedUser,
  clearRevoked,
  lockUser,
  markRevoked,
} from "./user-revocation";

export const STAFF_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Invites someone as staff, or rehires a former staff member. Like workspace
// invites: access starts right away if the email has an account, otherwise at
// their first sign-in. No email is sent.
export async function inviteStaff(actor: Actor, email: string): Promise<"added" | "invited"> {
  try {
    return await prisma.$transaction(async (tx) => {
      const account = await tx.user.findUnique({ where: { email }, select: { id: true } });
      const user = account ? await lockUser(tx, account.id) : null;
      const existing = user?.staffMember ?? (await tx.staffMember.findUnique({ where: { email } }));
      if (existing?.acceptedAt && !existing.removedAt) {
        throw new HTTPException(409, { message: "They already have access to the admin pages" });
      }
      if (existing?.role === "ADMIN") {
        throw new HTTPException(409, { message: "Admins are added with the seed script" });
      }

      // Actually worked here before, not just an invite that was withdrawn.
      const rehire = !!existing?.removedAt && !!existing.acceptedAt;
      if (user?.revokedAt) {
        // Removing staff also revokes their account, so rehiring undoes both.
        // Anyone else who's revoked needs a deliberate un-revoke first.
        if (!rehire) {
          throw new HTTPException(409, { message: "This user is revoked — un-revoke them first" });
        }
        await clearRevoked(tx, user.id);
      }

      const now = new Date();
      const data = {
        email,
        userId: user?.id ?? null,
        role: "STAFF" as const,
        invitedByUserId: actor.userId,
        invitedAt: now,
        expiresAt: new Date(now.getTime() + STAFF_INVITE_TTL_MS),
        acceptedAt: user ? now : null,
        removedAt: null,
      };
      if (existing) await tx.staffMember.update({ where: { id: existing.id }, data });
      else await tx.staffMember.create({ data });

      await writeAudit(tx, actor, {
        action: rehire ? "staff.rehire" : "staff.invite",
        targetUserId: user?.id ?? null,
        targetEmail: email,
      });
      return user ? "added" : "invited";
    });
  } catch (err) {
    // Two invites for one email at once, or they signed up in between.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new HTTPException(409, { message: "That invite just changed — try again" });
    }
    throw err;
  }
}

// Fires a staff member: ends their admin access and revokes their account, as
// an admin's revoke so another staff member can't undo it. For an invite
// nobody accepted yet there's no account, so it's just withdrawn.
export async function removeStaff(
  actor: Actor,
  staffId: string,
  reason: string,
): Promise<CleanupResult> {
  const userId = await prisma.$transaction(async (tx) => {
    const notFound = () => new HTTPException(404, { message: "Staff member not found" });
    const found = await tx.staffMember.findUnique({
      where: { id: staffId },
      select: { userId: true, role: true },
    });
    if (!found) throw notFound();
    if (found.role === "ADMIN") {
      throw new HTTPException(403, { message: "Admins can't be removed here" });
    }
    if (found.userId) await lockUser(tx, found.userId);

    // Matches the userId just read, so an invite accepted in between is
    // refused instead of being removed without revoking the account.
    const { count } = await tx.staffMember.updateMany({
      where: { id: staffId, userId: found.userId, removedAt: null },
      data: { removedAt: new Date() },
    });
    if (count === 0) {
      throw new HTTPException(409, { message: "Already removed, or just changed — refresh" });
    }
    const row = await tx.staffMember.findUniqueOrThrow({ where: { id: staffId } });
    if (row.userId) await markRevoked(tx, actor, row.userId, reason);
    await writeAudit(tx, actor, {
      action: "staff.remove",
      targetUserId: row.userId,
      targetEmail: row.email,
      reason,
    });
    return row.userId;
  });
  return userId ? cleanUpRevokedUser(userId) : { cancelledPosts: 0, complete: true };
}
