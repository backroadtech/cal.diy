BEGIN;

-- CreateEnum
CREATE TYPE "public"."BookingHQAccountMode" AS ENUM ('SOLO', 'TEAM');

-- CreateEnum
CREATE TYPE "public"."BookingHQDistributionMode" AS ENUM ('SOLO', 'FIXED_HOST', 'PRIORITY_CASCADE');

-- CreateEnum
CREATE TYPE "public"."BookingHQTimeOffScope" AS ENUM ('PERSONAL', 'BUSINESS');

-- CreateTable
CREATE TABLE "public"."BookingHQAccount" (
    "teamId" INTEGER NOT NULL,
    "hostUserId" INTEGER NOT NULL,
    "mode" "public"."BookingHQAccountMode" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingHQAccount_pkey" PRIMARY KEY ("teamId")
);

-- CreateTable
CREATE TABLE "public"."BookingHQMembership" (
    "userId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "excludedFromDistribution" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingHQMembership_pkey" PRIMARY KEY ("userId","teamId")
);

-- CreateTable
CREATE TABLE "public"."BookingHQSchedule" (
    "userId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "timeZone" TEXT NOT NULL,
    "intervals" JSONB NOT NULL,
    "minimumNoticeMinutes" INTEGER NOT NULL DEFAULT 60,
    "bookingWindowDays" INTEGER NOT NULL DEFAULT 60,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingHQSchedule_pkey" PRIMARY KEY ("userId","teamId")
);

-- CreateTable
CREATE TABLE "public"."BookingHQTimeOff" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "scope" "public"."BookingHQTimeOffScope" NOT NULL,
    "startTime" TIMESTAMPTZ(3) NOT NULL,
    "endTime" TIMESTAMPTZ(3) NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingHQTimeOff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."BookingHQEventPolicy" (
    "eventTypeId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "mode" "public"."BookingHQDistributionMode" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingHQEventPolicy_pkey" PRIMARY KEY ("eventTypeId")
);

-- CreateTable
CREATE TABLE "public"."BookingHQPriority" (
    "eventTypeId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,

    CONSTRAINT "BookingHQPriority_pkey" PRIMARY KEY ("eventTypeId","userId")
);

-- CreateIndex
CREATE INDEX "BookingHQMembership_teamId_active_idx" ON "public"."BookingHQMembership"("teamId", "active");

-- CreateIndex
CREATE INDEX "BookingHQTimeOff_userId_startTime_endTime_idx" ON "public"."BookingHQTimeOff"("userId", "startTime", "endTime");

-- CreateIndex
CREATE INDEX "BookingHQTimeOff_teamId_userId_idx" ON "public"."BookingHQTimeOff"("teamId", "userId");

-- CreateIndex
CREATE INDEX "BookingHQEventPolicy_teamId_idx" ON "public"."BookingHQEventPolicy"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "BookingHQEventPolicy_eventTypeId_teamId_key" ON "public"."BookingHQEventPolicy"("eventTypeId", "teamId");

-- CreateIndex
CREATE INDEX "BookingHQPriority_userId_teamId_idx" ON "public"."BookingHQPriority"("userId", "teamId");

-- CreateIndex
CREATE UNIQUE INDEX "BookingHQPriority_eventTypeId_rank_key" ON "public"."BookingHQPriority"("eventTypeId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "BookingHQ_EventType_id_teamId_key" ON "public"."EventType"("id", "teamId");

-- AddForeignKey
ALTER TABLE "public"."BookingHQAccount" ADD CONSTRAINT "BookingHQAccount_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQAccount" ADD CONSTRAINT "BookingHQAccount_hostUserId_teamId_fkey" FOREIGN KEY ("hostUserId", "teamId") REFERENCES "public"."Membership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQMembership" ADD CONSTRAINT "BookingHQMembership_userId_teamId_fkey" FOREIGN KEY ("userId", "teamId") REFERENCES "public"."Membership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQMembership" ADD CONSTRAINT "BookingHQMembership_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."BookingHQAccount"("teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQSchedule" ADD CONSTRAINT "BookingHQSchedule_userId_teamId_fkey" FOREIGN KEY ("userId", "teamId") REFERENCES "public"."BookingHQMembership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQTimeOff" ADD CONSTRAINT "BookingHQTimeOff_userId_teamId_fkey" FOREIGN KEY ("userId", "teamId") REFERENCES "public"."BookingHQMembership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQEventPolicy" ADD CONSTRAINT "BookingHQEventPolicy_eventTypeId_teamId_fkey" FOREIGN KEY ("eventTypeId", "teamId") REFERENCES "public"."EventType"("id", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQEventPolicy" ADD CONSTRAINT "BookingHQEventPolicy_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."BookingHQAccount"("teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQPriority" ADD CONSTRAINT "BookingHQPriority_eventTypeId_teamId_fkey" FOREIGN KEY ("eventTypeId", "teamId") REFERENCES "public"."BookingHQEventPolicy"("eventTypeId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."BookingHQPriority" ADD CONSTRAINT "BookingHQPriority_userId_teamId_fkey" FOREIGN KEY ("userId", "teamId") REFERENCES "public"."BookingHQMembership"("userId", "teamId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- BookingHQ domain-level invariants.

ALTER TABLE "BookingHQAccount"
ADD CONSTRAINT "BookingHQAccount_version_positive"
CHECK ("version" >= 1);

ALTER TABLE "BookingHQMembership"
ADD CONSTRAINT "BookingHQMembership_version_positive"
CHECK ("version" >= 1);

ALTER TABLE "BookingHQSchedule"
ADD CONSTRAINT "BookingHQSchedule_valid_settings"
CHECK (
    "version" >= 1
    AND "minimumNoticeMinutes" >= 0
    AND "bookingWindowDays" >= 1
    AND jsonb_typeof("intervals") = 'array'
);

ALTER TABLE "BookingHQTimeOff"
ADD CONSTRAINT "BookingHQTimeOff_valid_range"
CHECK ("endTime" > "startTime");

ALTER TABLE "BookingHQEventPolicy"
ADD CONSTRAINT "BookingHQEventPolicy_version_positive"
CHECK ("version" >= 1);

ALTER TABLE "BookingHQPriority"
ADD CONSTRAINT "BookingHQPriority_rank_positive"
CHECK ("rank" >= 1);

COMMIT;
