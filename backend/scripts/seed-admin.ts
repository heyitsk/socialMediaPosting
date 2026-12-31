// Makes someone an admin. The only way to: the API can only add staff.
//   bun scripts/seed-admin.ts name@example.com
// Works before or after their first sign-in. Without an account yet they have
// 7 days to sign in with Google using that address; run it again to extend.
import { writeAudit } from "../src/db/audit";
import { prisma } from "../src/db/client";

const email = process.argv[2]?.trim().toLowerCase();
if (!email?.includes("@")) {
  console.error("Usage: bun scripts/seed-admin.ts <email>");
  process.exit(1);
}

const linked = await prisma.$transaction(async (tx) => {
  const user = await tx.user.findUnique({ where: { email }, include: { staffMember: true } });
  if (user?.revokedAt) throw new Error("That account is revoked. Un-revoke it first.");

  const now = new Date();
  const data = {
    email,
    userId: user?.id ?? null,
    role: "ADMIN" as const,
    invitedAt: now,
    expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    acceptedAt: user ? now : null,
    removedAt: null,
  };
  const existing = user?.staffMember ?? (await tx.staffMember.findUnique({ where: { email } }));
  if (existing) await tx.staffMember.update({ where: { id: existing.id }, data });
  else await tx.staffMember.create({ data });
  await writeAudit(
    tx,
    { userId: null, email: "seed-admin script", role: "ADMIN" },
    { action: "admin.seed", targetUserId: user?.id ?? null, targetEmail: email },
  );
  return !!user;
});

console.log(linked ? "Done: they're an admin now." : "Done: they become an admin when they sign in.");
await prisma.$disconnect();
