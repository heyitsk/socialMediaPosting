import { z } from "@hono/zod-openapi";

// Its own file so routes/session.ts and routes/admin.ts can share it.
const roles = z.enum(["ADMIN", "STAFF"]);
export const platformRoleSchema = roles.openapi("PlatformRole");
// Inline, not platformRoleSchema.nullable(): that makes the shared PlatformRole
// component itself nullable in the generated spec.
export const nullablePlatformRoleSchema = roles.nullable();
