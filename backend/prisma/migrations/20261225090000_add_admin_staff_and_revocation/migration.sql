-- Platform admins and staff, account revocation, and the admin audit log.
-- The CHECK constraints at the end are hand-written: Prisma cannot model them.

-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('ADMIN', 'STAFF');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "revoke_reason" TEXT,
ADD COLUMN     "revoked_at" TIMESTAMP(3),
ADD COLUMN     "revoked_by_role" "PlatformRole",
ADD COLUMN     "revoked_by_user_id" TEXT;

-- CreateTable
CREATE TABLE "staff_members" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "user_id" TEXT,
    "role" "PlatformRole" NOT NULL DEFAULT 'STAFF',
    "invited_by_user_id" TEXT,
    "invited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "accepted_at" TIMESTAMP(3),
    "removed_at" TIMESTAMP(3),

    CONSTRAINT "staff_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit_logs" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "actor_email" TEXT NOT NULL,
    "actor_role" "PlatformRole" NOT NULL,
    "action" TEXT NOT NULL,
    "target_user_id" TEXT,
    "target_email" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "staff_members_email_key" ON "staff_members"("email");

-- CreateIndex
CREATE UNIQUE INDEX "staff_members_user_id_key" ON "staff_members"("user_id");

-- CreateIndex
CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at");

-- CreateIndex
CREATE INDEX "admin_audit_logs_target_user_id_created_at_idx" ON "admin_audit_logs"("target_user_id", "created_at");

-- CreateIndex
CREATE INDEX "posts_created_by_user_id_status_idx" ON "posts"("created_by_user_id", "status");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_members" ADD CONSTRAINT "staff_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_members" ADD CONSTRAINT "staff_members_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A revoke is all there or not there: never revoked with no role or reason.
ALTER TABLE "users" ADD CONSTRAINT "users_revocation_complete" CHECK (
  ("revoked_at" IS NULL AND "revoked_by_role" IS NULL AND "revoke_reason" IS NULL AND "revoked_by_user_id" IS NULL)
  OR ("revoked_at" IS NOT NULL AND "revoked_by_role" IS NOT NULL AND "revoke_reason" IS NOT NULL)
);

-- Invites are matched on lowercase email, and access always names an account.
ALTER TABLE "staff_members" ADD CONSTRAINT "staff_members_email_lowercase" CHECK ("email" = lower("email"));
ALTER TABLE "staff_members" ADD CONSTRAINT "staff_members_accepted_has_user" CHECK ("accepted_at" IS NULL OR "user_id" IS NOT NULL);
