import type { PlatformRole, Prisma } from "@prisma/client";

export type AuditAction =
  | "user.revoke"
  // An admin took over a staff revoke, so only an admin can undo it now.
  | "user.revoke_upgrade"
  // Revoke clicked on someone already revoked: only the cleanup ran again.
  | "user.revoke_rerun"
  | "user.unrevoke"
  | "staff.invite"
  | "staff.rehire"
  | "staff.remove"
  | "admin.seed";

// Whoever is acting on an admin route, as resolved by requireStaff.
export interface Actor {
  userId: string;
  email: string;
  role: PlatformRole;
}

// Takes a transaction, not the client: the entry must commit or roll back
// together with the change it describes.
export async function writeAudit(
  tx: Prisma.TransactionClient,
  actor: Omit<Actor, "userId"> & { userId: string | null },
  entry: {
    action: AuditAction;
    targetUserId: string | null;
    targetEmail: string;
    reason?: string;
  },
): Promise<void> {
  await tx.adminAuditLog.create({
    data: {
      actorUserId: actor.userId,
      actorEmail: actor.email,
      actorRole: actor.role,
      ...entry,
    },
  });
}
