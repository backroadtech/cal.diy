BEGIN;

-- CreateTable
CREATE TABLE "public"."BookingHQAdminAudit" (
    "id" TEXT NOT NULL,
    "teamId" INTEGER NOT NULL,
    "actorUserId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "beforeState" JSONB NOT NULL,
    "afterState" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingHQAdminAudit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."BookingHQIdempotency" (
    "teamId" INTEGER NOT NULL,
    "actorUserId" INTEGER NOT NULL,
    "operation" TEXT NOT NULL,
    "keyHash" VARCHAR(64) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "response" JSONB NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BookingHQIdempotency_pkey" PRIMARY KEY ("teamId","actorUserId","operation","keyHash")
);

-- CreateIndex
CREATE INDEX "BookingHQAdminAudit_teamId_createdAt_idx" ON "public"."BookingHQAdminAudit"("teamId", "createdAt");

-- CreateIndex
CREATE INDEX "BookingHQAdminAudit_teamId_resourceType_resourceId_idx" ON "public"."BookingHQAdminAudit"("teamId", "resourceType", "resourceId");

-- CreateIndex
CREATE INDEX "BookingHQAdminAudit_teamId_actorUserId_idx" ON "public"."BookingHQAdminAudit"("teamId", "actorUserId");

-- CreateIndex
CREATE INDEX "BookingHQIdempotency_expiresAt_idx" ON "public"."BookingHQIdempotency"("expiresAt");

-- AddForeignKey
ALTER TABLE "public"."BookingHQAdminAudit" ADD CONSTRAINT "BookingHQAdminAudit_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."BookingHQAccount"("teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQAdminAudit" ADD CONSTRAINT "BookingHQAdminAudit_actorUserId_teamId_fkey" FOREIGN KEY ("actorUserId", "teamId") REFERENCES "public"."BookingHQMembership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQIdempotency" ADD CONSTRAINT "BookingHQIdempotency_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."BookingHQAccount"("teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQIdempotency" ADD CONSTRAINT "BookingHQIdempotency_actorUserId_teamId_fkey" FOREIGN KEY ("actorUserId", "teamId") REFERENCES "public"."BookingHQMembership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Administrative audit validation.

ALTER TABLE "BookingHQAdminAudit"
ADD CONSTRAINT "BookingHQAdminAudit_valid_metadata"
CHECK (
    length(action) BETWEEN 1 AND 100
    AND length("resourceType") BETWEEN 1 AND 100
    AND length("resourceId") BETWEEN 1 AND 255
    AND length("requestId") BETWEEN 1 AND 255
    AND jsonb_typeof("beforeState") = 'object'
    AND jsonb_typeof("afterState") = 'object'
);

-- Prevent modification or deletion through ordinary SQL operations.

CREATE FUNCTION bookinghq_reject_admin_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'BookingHQ administrative audit is append-only'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER bookinghq_admin_audit_append_only
BEFORE UPDATE OR DELETE ON "BookingHQAdminAudit"
FOR EACH ROW
EXECUTE FUNCTION bookinghq_reject_admin_audit_mutation();

CREATE TRIGGER bookinghq_admin_audit_no_truncate
BEFORE TRUNCATE ON "BookingHQAdminAudit"
FOR EACH STATEMENT
EXECUTE FUNCTION bookinghq_reject_admin_audit_mutation();

-- Idempotency validation.

ALTER TABLE "BookingHQIdempotency"
ADD CONSTRAINT "BookingHQIdempotency_valid_record"
CHECK (
    length(operation) BETWEEN 1 AND 100
    AND "keyHash" ~ '^[a-f0-9]{64}$'
    AND "requestHash" ~ '^[a-f0-9]{64}$'
    AND "statusCode" BETWEEN 200 AND 299
    AND "expiresAt" > "createdAt"
    AND jsonb_typeof(response) = 'object'
);

COMMIT;
