import type { GoogleIdentity } from "../lib/google-login";
import { prisma } from "./client";
import { acceptStaffInvite } from "./staff";

export class AccountRevokedError extends Error {
  constructor() {
    super("account revoked");
  }
}

// Called on every successful Google sign-in. Throws AccountRevokedError, with
// nothing changed, for a revoked account. Matches on Google's `sub`, never
// on email alone — the one exception is linking a pre-login row that has no
// googleSub yet (the pre-login seeded user). websitePlan.md §9.4.
export async function upsertUserFromGoogle(identity: GoogleIdentity) {
  const profile = { name: identity.name, avatarUrl: identity.avatarUrl, lastLoginAt: new Date() };

  return prisma.$transaction(async (tx) => {
    let user = await tx.user.findUnique({ where: { googleSub: identity.sub } });

    if (user) {
      if (user.revokedAt) throw new AccountRevokedError();
      user = await tx.user.update({
        where: { id: user.id },
        data: { ...profile, email: identity.email },
      });
    } else {
      const unlinked = await tx.user.findFirst({
        where: { email: identity.email, googleSub: null },
      });
      if (unlinked?.revokedAt) throw new AccountRevokedError();
      user = unlinked
        ? await tx.user.update({
            where: { id: unlinked.id },
            data: { ...profile, googleSub: identity.sub },
          })
        : await tx.user.create({
            data: { ...profile, email: identity.email, googleSub: identity.sub },
          });
    }

    // Every user always has their own Personal workspace — created at signup
    // (or for a linked row that somehow has none). It can't be deleted.
    const personal = await tx.workspace.findFirst({
      where: { ownerUserId: user.id, isPersonal: true },
      select: { id: true },
    });
    if (!personal) {
      await tx.workspace.create({
        data: {
          name: "Personal",
          ownerUserId: user.id,
          isPersonal: true,
          memberships: { create: { userId: user.id } },
        },
      });
    }

    // Invites to a user who already existed were accepted when they were
    // sent (routes/invites.ts) — this catches the ones sent before signup.
    const invites = await tx.workspaceInvite.findMany({
      where: {
        email: identity.email,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
        workspace: { deletedAt: null },
      },
    });
    for (const invite of invites) {
      await tx.membership.upsert({
        where: { userId_workspaceId: { userId: user.id, workspaceId: invite.workspaceId } },
        update: {},
        create: { userId: user.id, workspaceId: invite.workspaceId, role: invite.role },
      });
      await tx.workspaceInvite.update({
        where: { id: invite.id },
        data: { acceptedAt: new Date() },
      });
    }

    await acceptStaffInvite(tx, user);

    return user;
  });
}
