import { recordBookingActivity } from "./activity-recording.service";
import { createHash, randomUUID } from "node:crypto";

import { AccountAccessService } from "./account-access.service";
import { PrismaAccountAccessRepository } from "./account-access.repository";
import type { MutationTransaction } from "./distribution-mutation.service";
import { buildScheduleWindows } from "./schedule-windows";

export interface ReassignmentInput {
  toUserId: number;
  reason: string;
  expectedVersion: number;
  idempotencyKey: string;
}

export interface ReassignmentResult {
  uid: string;
  teamId: number;
  previousUserId: number;
  hostUserId: number;
  version: number;
  start: number;
  end: number;
}

interface BookingRecord {
  id: number;
  eventTypeId: number;
  uid: string;
  userId: number | null;
  start: number;
  end: number;
  version: number;
  status: string;
  beforeBuffer: number;
  afterBuffer: number;
  supported: boolean;
}

interface TargetRecord {
  userId: number;
  email: string;
  active: boolean;
  accepted: boolean;
  locked: boolean;
  excluded: boolean;
  timeZone: string | null;
  intervals: unknown;
}

export class ReassignmentError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "ReassignmentError";
  }
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const validId = (value: number) =>
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 2147483647;

const overlaps = (
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number
) => aStart < bEnd && bStart < aEnd;

/**
 * Internal development-only reassignment.
 *
 * Requires a READ COMMITTED interactive transaction.
 * All BookingHQ lifecycle writers must participate in the
 * same serialization and account-locking protocol.
 *
 * No external calendar or notification side effects.
 */
export async function reassignBookingInTransaction(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  uid: string,
  input: ReassignmentInput,
  now: number
): Promise<ReassignmentResult> {
  if (
    !validId(teamId) ||
    typeof uid !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(uid)
  ) {
    throw new ReassignmentError(404, "Booking not found");
  }

  if (
    !input ||
    !validId(input.toUserId) ||
    !validId(input.expectedVersion) ||
    input.expectedVersion >= 2147483647 ||
    typeof input.reason !== "string" ||
    input.reason.trim().length < 1 ||
    input.reason.trim().length > 500 ||
    typeof input.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey) ||
    !Number.isSafeInteger(now) ||
    Math.abs(now) > 8.64e15
  ) {
    throw new ReassignmentError(400, "Invalid reassignment input");
  }

  const access = new AccountAccessService(
    new PrismaAccountAccessRepository(tx)
  );

  await access.requirePermission(
    actorUserId,
    teamId,
    "reassign_booking"
  );

  // Same transaction lock as atomic appointment creation.
  await tx.$queryRaw`
    SELECT 1 AS locked
    FROM pg_advisory_xact_lock(856, 1)
  `;

  const accounts = await tx.$queryRaw<
    { mode: string }[]
  >`
    SELECT mode::text AS mode
    FROM "BookingHQAccount"
    WHERE "teamId" = ${teamId}
    FOR UPDATE
  `;

  if (accounts.length !== 1) {
    throw new ReassignmentError(404, "Booking not found");
  }

  // Recheck administrative authority under row locks.
  await tx.$queryRaw`
    SELECT n.id
    FROM "Membership" n
    JOIN "BookingHQMembership" m
      ON m."teamId" = n."teamId"
      AND m."userId" = n."userId"
    JOIN users u ON u.id = n."userId"
    WHERE n."teamId" = ${teamId}
      AND n."userId" = ${actorUserId}
    FOR UPDATE OF n, m, u
  `;

  await access.requirePermission(
    actorUserId,
    teamId,
    "reassign_booking"
  );

  const reason = input.reason.trim();
  const operation = "REASSIGN_BOOKING";
  const keyHash = hash(input.idempotencyKey);

  const requestHash = hash(JSON.stringify({
    uid,
    toUserId: input.toUserId,
    reason,
    expectedVersion: input.expectedVersion,
  }));

  const previous = await tx.$queryRaw<
    {
      requestHash: string;
      response: ReassignmentResult;
      expired: boolean;
    }[]
  >`
    SELECT
      "requestHash",
      response,
      ("expiresAt" <= CURRENT_TIMESTAMP) AS expired
    FROM "BookingHQIdempotency"
    WHERE "teamId" = ${teamId}
      AND "actorUserId" = ${actorUserId}
      AND operation = ${operation}
      AND "keyHash" = ${keyHash}
  `;

  const bookings = await tx.$queryRaw<
    BookingRecord[]
  >`
    SELECT
      b.id,
      b."eventTypeId",
      b.uid,
      b."userId",
      b.status::text AS status,
      b."iCalSequence" + 1 AS version,
      b."bookingHQBeforeBufferMinutes" AS "beforeBuffer",
      b."bookingHQAfterBufferMinutes" AS "afterBuffer",
      (EXTRACT(EPOCH FROM b."startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM b."endTime") * 1000)
        ::double precision AS "end",
      (
        e.hidden = true
        AND e."seatsPerTimeSlot" IS NULL
        AND e."assignAllTeamMembers" = false
        AND e."schedulingType" IS NULL
        AND e."recurringEvent" IS NULL
        AND b."recurringEventId" IS NULL
        AND b."destinationCalendarId" IS NULL
        AND b.location IS NULL
        AND b.paid = false
        AND NOT EXISTS (
          SELECT 1 FROM "BookingReference" r
          WHERE r."bookingId" = b.id
        )
      ) AS supported
    FROM "Booking" b
    JOIN "EventType" e ON e.id = b."eventTypeId"
    JOIN "BookingHQEventPolicy" p
      ON p."eventTypeId" = e.id
      AND p."teamId" = e."teamId"
    WHERE b.uid = ${uid}
      AND p."teamId" = ${teamId}
      AND b."idempotencyKey" LIKE 'bookinghq:%'
      AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
    FOR UPDATE OF b, e, p
  `;

  if (bookings.length !== 1) {
    throw new ReassignmentError(404, "Booking not found");
  }

  if (previous.length > 0) {
    if (
      previous[0].expired ||
      previous[0].requestHash !== requestHash
    ) {
      throw new ReassignmentError(
        409, "Idempotency key cannot be reused"
      );
    }

    return previous[0].response;
  }

  const booking = bookings[0];

  if (
    !booking.supported ||
    booking.status !== "accepted" ||
    booking.userId === null ||
    booking.start <= now
  ) {
    throw new ReassignmentError(
      409, "Appointment cannot be reassigned"
    );
  }

  if (booking.version !== input.expectedVersion) {
    throw new ReassignmentError(
      409, "Booking version conflict"
    );
  }

  if (
    accounts[0].mode !== "TEAM" ||
    booking.userId === input.toUserId
  ) {
    throw new ReassignmentError(
      400, "Invalid reassignment target"
    );
  }

  const targets = await tx.$queryRaw<
    TargetRecord[]
  >`
    SELECT
      m."userId",
      u.email,
      m.active,
      n.accepted,
      u.locked,
      m."excludedFromDistribution" AS excluded,
      s."timeZone",
      s.intervals
    FROM "BookingHQMembership" m
    JOIN "Membership" n
      ON n."teamId" = m."teamId"
      AND n."userId" = m."userId"
    JOIN users u ON u.id = m."userId"
    LEFT JOIN "BookingHQSchedule" s
      ON s."teamId" = m."teamId"
      AND s."userId" = m."userId"
    WHERE m."teamId" = ${teamId}
      AND m."userId" = ${input.toUserId}
    FOR UPDATE OF m, n, u
  `;

  if (targets.length !== 1) {
    throw new ReassignmentError(
      400, "Representative is not eligible"
    );
  }

  const target = targets[0];

  if (
    !target.active ||
    !target.accepted ||
    target.locked ||
    target.excluded ||
    !target.timeZone ||
    !/^bookinghq-.*@example\.invalid$/i.test(target.email)
  ) {
    throw new ReassignmentError(
      400, "Representative is not eligible"
    );
  }

  const windows = buildScheduleWindows(
    target.timeZone,
    target.intervals,
    booking.start,
    booking.end
  );

  if (!windows.some(
    window =>
      window.start <= booking.start &&
      window.end >= booking.end
  )) {
    throw new ReassignmentError(
      409, "Representative is unavailable"
    );
  }

  // Preserve original booking buffers instead of using
  // the event type's potentially changed configuration.
  const bufferedStart =
    booking.start - booking.beforeBuffer * 60000;

  const bufferedEnd =
    booking.end + booking.afterBuffer * 60000;

  const away = await tx.$queryRaw<
    { start: number; end: number }[]
  >`
    SELECT
      (EXTRACT(EPOCH FROM "startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM "endTime") * 1000)
        ::double precision AS "end"
    FROM "BookingHQTimeOff"
    WHERE "userId" = ${input.toUserId}
      AND (
        scope = 'PERSONAL' OR
        "teamId" = ${teamId}
      )
      AND "startTime" <
        to_timestamp(${bufferedEnd}::double precision / 1000)
      AND "endTime" >
        to_timestamp(${bufferedStart}::double precision / 1000)
  `;

  if (away.length > 0) {
    throw new ReassignmentError(
      409, "Representative is unavailable"
    );
  }

  const occupancy = await tx.$queryRaw<
    { start: number; end: number }[]
  >`
    SELECT
      (
        EXTRACT(EPOCH FROM "startTime") * 1000
        - "bookingHQBeforeBufferMinutes" * 60000.0
      )::double precision AS start,
      (
        EXTRACT(EPOCH FROM "endTime") * 1000
        + "bookingHQAfterBufferMinutes" * 60000.0
      )::double precision AS "end"
    FROM "Booking"
    WHERE "userId" = ${input.toUserId}
      AND id <> ${booking.id}
      AND status IN ('accepted', 'pending', 'awaiting_host')
      AND tsrange(
        "startTime" -
          "bookingHQBeforeBufferMinutes" * INTERVAL '1 minute',
        "endTime" +
          "bookingHQAfterBufferMinutes" * INTERVAL '1 minute',
        '[)'
      ) && tsrange(
        to_timestamp(${bufferedStart}::double precision / 1000)
          AT TIME ZONE 'UTC',
        to_timestamp(${bufferedEnd}::double precision / 1000)
          AT TIME ZONE 'UTC',
        '[)'
      )
  `;

  if (occupancy.some(
    item => overlaps(
      item.start,
      item.end,
      bufferedStart,
      bufferedEnd
    )
  )) {
    throw new ReassignmentError(
      409, "Representative is unavailable"
    );
  }

  const result: ReassignmentResult = {
    uid,
    teamId,
    previousUserId: booking.userId,
    hostUserId: target.userId,
    version: booking.version + 1,
    start: booking.start,
    end: booking.end,
  };

  const changed = await tx.$executeRaw`
    UPDATE "Booking"
    SET
      "userId" = ${target.userId},
      "userPrimaryEmail" = ${target.email},
      "reassignById" = ${actorUserId},
      "iCalSequence" = "iCalSequence" + 1,
      "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id = ${booking.id}
      AND "iCalSequence" = ${booking.version - 1}
      AND status = 'accepted'
  `;

  if (changed !== 1) {
    throw new ReassignmentError(
      409, "Booking version conflict"
    );
  }

  await recordBookingActivity(tx, {
    teamId,
    bookingId: booking.id,
    eventTypeId: booking.eventTypeId,
    type: "reassigned",
    actor: { kind: "staff", userId: actorUserId },
    bookingVersion: result.version,
    previous: {
      start: booking.start,
      end: booking.end,
      hostUserId: booking.userId,
    },
    current: {
      start: result.start,
      end: result.end,
      hostUserId: result.hostUserId,
    },
  });

  // Keep the internal reason in the protected admin audit,
  // not in the customer-visible booking response.
  await tx.$executeRaw`
    INSERT INTO "BookingHQAdminAudit" (
      id, "teamId", "actorUserId",
      action, "resourceType", "resourceId",
      "requestId", "beforeState", "afterState"
    )
    VALUES (
      ${randomUUID()}, ${teamId}, ${actorUserId},
      ${operation}, 'BOOKING', ${uid},
      ${randomUUID()},
      ${JSON.stringify({
        hostUserId: booking.userId,
        version: booking.version,
        start: booking.start,
        end: booking.end
      })}::jsonb,
      ${JSON.stringify({
        hostUserId: target.userId,
        version: result.version,
        start: booking.start,
        end: booking.end,
        reason
      })}::jsonb
    )
  `;

  await tx.$executeRaw`
    INSERT INTO "BookingHQIdempotency" (
      "teamId", "actorUserId", operation,
      "keyHash", "requestHash", response,
      "statusCode", "expiresAt"
    )
    VALUES (
      ${teamId}, ${actorUserId}, ${operation},
      ${keyHash}, ${requestHash},
      ${JSON.stringify(result)}::jsonb,
      200, CURRENT_TIMESTAMP + INTERVAL '24 hours'
    )
  `;

  return result;
}
