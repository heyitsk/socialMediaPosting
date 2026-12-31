-- V2: Google Business Profile locations, confirmed facts and services, keyword
-- plans, and the log of decisions people made about them. v2SchemaDesign.md.
-- The partial unique indexes and CHECK constraints at the end are hand-written:
-- Prisma can't model them.

-- CreateEnum
CREATE TYPE "AuditActorRole" AS ENUM ('WORKSPACE_OWNER', 'WORKSPACE_ADMIN', 'PLATFORM_STAFF', 'PLATFORM_ADMIN');

-- AlterEnum
ALTER TYPE "Platform" ADD VALUE 'GOOGLE_BUSINESS';

-- AlterEnum
ALTER TYPE "ConnectionMethod" ADD VALUE 'GOOGLE_BUSINESS_LOGIN';

-- CreateTable
CREATE TABLE "gbp_locations" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "connected_account_id" TEXT NOT NULL,
    "google_location_id" TEXT NOT NULL,
    "name" TEXT,
    "phone" TEXT,
    "website" TEXT,
    "address" JSONB,
    "hours" JSONB,
    "categories" JSONB,
    "services" JSONB,
    "description" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "has_voice_of_merchant" BOOLEAN,
    "dismissed_fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "last_synced_at" TIMESTAMP(3),
    "disconnected_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gbp_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "business_facts" (
    "id" TEXT NOT NULL,
    "gbp_location_id" TEXT NOT NULL,
    "name" TEXT,
    "phone" TEXT,
    "website" TEXT,
    "address" JSONB,
    "hours" JSONB,
    "categories" JSONB,
    "description" TEXT,
    "current_offer" TEXT,
    "offer_ends_at" TIMESTAMP(3),
    "confirmed_at" TIMESTAMP(3),
    "confirmed_by_user_id" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "pin_confirmed_at" TIMESTAMP(3),
    "pin_confirmed_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "business_facts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "business_services" (
    "id" TEXT NOT NULL,
    "gbp_location_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price" DECIMAL(12,2),
    "currency" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),

    CONSTRAINT "business_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "keyword_plans" (
    "id" TEXT NOT NULL,
    "gbp_location_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "superseded_at" TIMESTAMP(3),
    "review_needed_at" TIMESTAMP(3),

    CONSTRAINT "keyword_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "keywords" (
    "id" TEXT NOT NULL,
    "keyword_plan_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "phrase" TEXT NOT NULL,
    "service_id" TEXT,

    CONSTRAINT "keywords_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "gbp_location_id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "actor_email" TEXT NOT NULL,
    "actor_role" "AuditActorRole" NOT NULL,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "gbp_locations_connected_account_id_idx" ON "gbp_locations"("connected_account_id");

-- CreateIndex
CREATE INDEX "gbp_locations_last_synced_at_idx" ON "gbp_locations"("last_synced_at");

-- CreateIndex
CREATE UNIQUE INDEX "gbp_locations_workspace_id_google_location_id_key" ON "gbp_locations"("workspace_id", "google_location_id");

-- CreateIndex
CREATE UNIQUE INDEX "business_facts_gbp_location_id_key" ON "business_facts"("gbp_location_id");

-- CreateIndex
CREATE INDEX "business_services_gbp_location_id_idx" ON "business_services"("gbp_location_id");

-- CreateIndex
CREATE UNIQUE INDEX "keyword_plans_gbp_location_id_version_key" ON "keyword_plans"("gbp_location_id", "version");

-- CreateIndex
CREATE INDEX "keywords_service_id_idx" ON "keywords"("service_id");

-- CreateIndex
CREATE UNIQUE INDEX "keywords_keyword_plan_id_position_key" ON "keywords"("keyword_plan_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "keywords_keyword_plan_id_phrase_key" ON "keywords"("keyword_plan_id", "phrase");

-- CreateIndex
CREATE INDEX "audit_events_gbp_location_id_created_at_idx" ON "audit_events"("gbp_location_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_events_workspace_id_created_at_idx" ON "audit_events"("workspace_id", "created_at");

-- AddForeignKey
ALTER TABLE "gbp_locations" ADD CONSTRAINT "gbp_locations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gbp_locations" ADD CONSTRAINT "gbp_locations_connected_account_id_fkey" FOREIGN KEY ("connected_account_id") REFERENCES "connected_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_facts" ADD CONSTRAINT "business_facts_gbp_location_id_fkey" FOREIGN KEY ("gbp_location_id") REFERENCES "gbp_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_facts" ADD CONSTRAINT "business_facts_confirmed_by_user_id_fkey" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_facts" ADD CONSTRAINT "business_facts_pin_confirmed_by_user_id_fkey" FOREIGN KEY ("pin_confirmed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_services" ADD CONSTRAINT "business_services_gbp_location_id_fkey" FOREIGN KEY ("gbp_location_id") REFERENCES "gbp_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keyword_plans" ADD CONSTRAINT "keyword_plans_gbp_location_id_fkey" FOREIGN KEY ("gbp_location_id") REFERENCES "gbp_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keyword_plans" ADD CONSTRAINT "keyword_plans_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keywords" ADD CONSTRAINT "keywords_keyword_plan_id_fkey" FOREIGN KEY ("keyword_plan_id") REFERENCES "keyword_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keywords" ADD CONSTRAINT "keywords_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "business_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A Google location is connected in one workspace at a time. Disconnected rows
-- stay, so their workspace finds them again on reconnect.
CREATE UNIQUE INDEX "gbp_locations_one_active_workspace" ON "gbp_locations"("google_location_id") WHERE "disconnected_at" IS NULL;

-- One current plan per location, also when two staff save at the same moment.
CREATE UNIQUE INDEX "keyword_plans_one_current_per_location" ON "keyword_plans"("gbp_location_id") WHERE "superseded_at" IS NULL;

-- The pin is all there or not there.
ALTER TABLE "business_facts" ADD CONSTRAINT "business_facts_pin_complete" CHECK (
  ("latitude" IS NULL AND "longitude" IS NULL AND "pin_confirmed_at" IS NULL)
  OR ("latitude" IS NOT NULL AND "longitude" IS NOT NULL AND "pin_confirmed_at" IS NOT NULL)
);
ALTER TABLE "business_facts" ADD CONSTRAINT "business_facts_pin_in_range" CHECK (
  "latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180
);

-- A price always has a currency.
ALTER TABLE "business_services" ADD CONSTRAINT "business_services_price_has_currency" CHECK (("price" IS NULL) = ("currency" IS NULL));

-- With the unique (plan, position) index this allows at most 5 per plan.
ALTER TABLE "keywords" ADD CONSTRAINT "keywords_position_range" CHECK ("position" BETWEEN 1 AND 5);
-- So "Root Canal " and "root canal" collide on the unique (plan, phrase) index.
ALTER TABLE "keywords" ADD CONSTRAINT "keywords_phrase_normalized" CHECK ("phrase" <> '' AND "phrase" = lower(btrim("phrase")));
