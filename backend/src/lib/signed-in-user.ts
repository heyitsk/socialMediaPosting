import type { Context } from "hono";
import { prisma } from "../db/client";
import { readSession } from "./session";

// The user behind this request, or null if there's no session or the account
// is revoked. Use this, not readSession, to decide whether someone is signed
// in. Revoking also deletes the sessions, but a login that was in flight can
// create one just afterwards, so the session alone isn't proof.
export async function readSignedInUser(c: Context): Promise<string | null> {
  const userId = await readSession(c);
  if (!userId) return null;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { revokedAt: true },
  });
  return user && !user.revokedAt ? userId : null;
}
