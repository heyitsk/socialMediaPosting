import type { Prisma } from "@prisma/client";
import type { Actor } from "./audit";
import { prisma } from "./client";

// The admin-page access this user has right now, or null. Read on every admin
// request, so removing someone takes effect on their next one.
export async function getActiveStaff(userId: string): Promise<Actor | null> {
  const row = await prisma.staffMember.findUnique({
    where: { userId },
    select: { role: true, acceptedAt: true, removedAt: true, user: { select: { email: true } } },
  });
  if (!row?.user || !row.acceptedAt || row.removedAt) return null;
  return { userId, email: row.user.email, role: row.role };
}

// Called at every sign-in with the Google-verified email: links a pending
// staff invite to the account. After that only the user id matters.
export async function acceptStaffInvite(
  tx: Prisma.TransactionClient,
  user: { id: string; email: string },
): Promise<void> {
  const invite = await tx.staffMember.findUnique({ where: { email: user.email } });
  if (!invite || invite.userId || invite.removedAt || invite.expiresAt <= new Date()) return;

  // Their Google address changed since an earlier staff row was linked. One
  // row per account: keep access they already have, otherwise the new invite
  // replaces the old row (its history is in the audit log).
  const earlier = await tx.staffMember.findUnique({ where: { userId: user.id } });
  if (earlier) {
    await tx.staffMember.delete({ where: { id: earlier.removedAt ? earlier.id : invite.id } });
    if (!earlier.removedAt) return;
  }
  await tx.staffMember.update({
    where: { id: invite.id },
    data: { userId: user.id, acceptedAt: new Date() },
  });
}
