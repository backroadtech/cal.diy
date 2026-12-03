import {
  loadAvailabilitySnapshot,
  evaluateAvailabilitySnapshot,
} from "./availability.repository";
import { guestCredentialExpiry } from "./guest-credential.service";
import { createHash, randomUUID } from "node:crypto";
import { AccountAccessService } from "./account-access.service";
import { PrismaAccountAccessRepository } from "./account-access.repository";
import { canViewBooking } from "./account-policy";
import type { MutationTransaction } from "./distribution-mutation.service";
import { recordBookingActivity } from "./activity-recording.service";

export class StaffLifecycleError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "StaffLifecycleError";
  }
}

export interface StaffCancellationInput {
  expectedVersion: number;
  idempotencyKey: string;
  reason?: string;
}

export interface StaffBookingState {
  uid: string;
  businessId: number;
  eventTypeId: number;
  hostUserId: number;
  status: string;
  version: number;
  start: number;
  end: number;
}

export interface LockedStaffBooking extends StaffBookingState {
  bookingId: number;
  supported: boolean;
  disableCancelling: boolean;
  disableRescheduling: boolean;
  minimumRescheduleNotice: number;
  slotInterval: number;
  beforeBuffer: number;
  afterBuffer: number;
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const validId = (value: number) =>
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 2147483647;

export function normalizeStaffReason(
  reason: unknown
): string | null {
  if (reason === undefined) return null;

  if (
    typeof reason !== "string" ||
    reason.length > 500 ||
    reason.includes("\u0000")
  ) {
    throw new StaffLifecycleError(400, "Invalid reason");
  }

  for (const character of reason) {
    const code = character.codePointAt(0)!;

    if (code >= 0xd800 && code <= 0xdfff) {
      throw new StaffLifecycleError(400, "Invalid reason");
    }
  }

  return reason.trim() || null;
}

export function validateStaffMutation(
  input: StaffCancellationInput,
  now: number
): void {
  if (
    !input ||
    !validId(input.expectedVersion) ||
    input.expectedVersion >= 2147483647 ||
    typeof input.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey) ||
    !Number.isSafeInteger(now) ||
    Math.abs(now) > 8.64e15
  ) {
    throw new StaffLifecycleError(
      400, "Invalid appointment request"
    );
  }
}

/**
 * Requires an interactive READ COMMITTED transaction.
 * Authorization is checked again under mutation locks.
 * Guest credentials are not required or exposed.
 */
export async function lockStaffBooking(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  uid: string
): Promise<LockedStaffBooking> {
  if (
    !validId(teamId) ||
    typeof uid !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(uid)
  ) {
    throw new StaffLifecycleError(404, "Booking not found");
  }

  const access = new AccountAccessService(
    new PrismaAccountAccessRepository(tx)
  );

  await access.requireMembership(actorUserId, teamId);

  await tx.$queryRaw`
    SELECT 1::int AS locked
    FROM pg_advisory_xact_lock(856, 1)
  `;

  const accounts = await tx.$queryRaw<{ teamId: number }[]>`
    SELECT "teamId"
    FROM "BookingHQAccount"
    WHERE "teamId" = ${teamId}
    FOR UPDATE
  `;

  if (accounts.length !== 1) {
    throw new StaffLifecycleError(404, "Booking not found");
  }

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

  const actor = await access.requireMembership(
    actorUserId, teamId
  );

  const rows = await tx.$queryRaw<LockedStaffBooking[]>`
    SELECT
      b.id AS "bookingId",
      b.uid,
      p."teamId" AS "businessId",
      b."eventTypeId",
      b."userId" AS "hostUserId",
      b.status::text AS status,
      b."iCalSequence" + 1 AS version,
      (EXTRACT(EPOCH FROM b."startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM b."endTime") * 1000)
        ::double precision AS "end",
      COALESCE(e."disableCancelling", false)
        AS "disableCancelling",
      COALESCE(e."disableRescheduling", false)
        AS "disableRescheduling",
      COALESCE(e."minimumRescheduleNotice", 0)
        AS "minimumRescheduleNotice",
      COALESCE(e."slotInterval", e.length)
        AS "slotInterval",
      b."bookingHQBeforeBufferMinutes"
        AS "beforeBuffer",
      b."bookingHQAfterBufferMinutes"
        AS "afterBuffer",
      (
        e.hidden = true
        AND e.price = 0
        AND e."seatsPerTimeSlot" IS NULL
        AND e."assignAllTeamMembers" = false
        AND e."schedulingType" IS NULL
        AND e."recurringEvent" IS NULL
        AND b."recurringEventId" IS NULL
        AND b."destinationCalendarId" IS NULL
        AND b.location IS NULL
        AND b.paid = false
        AND NOT EXISTS (
          SELECT 1
          FROM "BookingReference" r
          WHERE r."bookingId" = b.id
        )
      ) AS supported
    FROM "Booking" b
    JOIN "BookingHQEventPolicy" p
      ON p."eventTypeId" = b."eventTypeId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    WHERE b.uid = ${uid}
      AND p."teamId" = ${teamId}
      AND b."userId" IS NOT NULL
      AND b."idempotencyKey" LIKE 'bookinghq:%'
      AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
    FOR UPDATE OF b, p, e
  `;

  if (
    rows.length !== 1 ||
    !canViewBooking(actor, teamId, rows[0].hostUserId)
  ) {
    throw new StaffLifecycleError(404, "Booking not found");
  }

  return rows[0];
}

export function bookingState(
  booking: LockedStaffBooking
): StaffBookingState {
  return {
    uid: booking.uid,
    businessId: booking.businessId,
    eventTypeId: booking.eventTypeId,
    hostUserId: booking.hostUserId,
    status: booking.status,
    version: booking.version,
    start: booking.start,
    end: booking.end,
  };
}

export async function readStaffReplay(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  operation: string,
  keyHash: string,
  requestHash: string
): Promise<StaffBookingState | null> {
  const rows = await tx.$queryRaw<{
    requestHash: string;
    response: StaffBookingState;
    expired: boolean;
  }[]>`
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

  if (rows.length === 0) return null;

  if (
    rows.length !== 1 ||
    rows[0].expired ||
    rows[0].requestHash !== requestHash
  ) {
    throw new StaffLifecycleError(
      409, "Idempotency key cannot be reused"
    );
  }

  return rows[0].response;
}

export async function recordStaffMutation(
  tx: MutationTransaction,
  actorUserId: number,
  operation: string,
  keyHash: string,
  requestHash: string,
  before: StaffBookingState,
  after: StaffBookingState,
  reason: string | null
): Promise<void> {
  const auditCount = await tx.$executeRaw`
    INSERT INTO "BookingHQAdminAudit" (
      id, "teamId", "actorUserId",
      action, "resourceType", "resourceId",
      "requestId", "beforeState", "afterState"
    )
    VALUES (
      ${randomUUID()},
      ${before.businessId},
      ${actorUserId},
      ${operation},
      'BOOKING',
      ${before.uid},
      ${randomUUID()},
      ${JSON.stringify(before)}::jsonb,
      ${JSON.stringify({
        ...after, reason
      })}::jsonb
    )
  `;

  const replayCount = await tx.$executeRaw`
    INSERT INTO "BookingHQIdempotency" (
      "teamId", "actorUserId", operation,
      "keyHash", "requestHash", response,
      "statusCode", "expiresAt"
    )
    VALUES (
      ${before.businessId},
      ${actorUserId},
      ${operation},
      ${keyHash},
      ${requestHash},
      ${JSON.stringify(after)}::jsonb,
      200,
      CURRENT_TIMESTAMP + INTERVAL '24 hours'
    )
  `;

  if (auditCount !== 1 || replayCount !== 1) {
    throw new Error("Staff mutation persistence failed");
  }
}

export async function cancelStaffBooking(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  uid: string,
  input: StaffCancellationInput,
  now: number
): Promise<StaffBookingState> {
  validateStaffMutation(input, now);

  const reason = normalizeStaffReason(input.reason);

  const booking = await lockStaffBooking(
    tx, actorUserId, teamId, uid
  );

  const operation = "CANCEL_BOOKING";
  const keyHash = hash(input.idempotencyKey);

  const requestHash = hash(JSON.stringify({
    uid,
    expectedVersion: input.expectedVersion,
    reason,
  }));

  // Current business and host authorization must be
  // established before returning a cached response.
  const replay = await readStaffReplay(
    tx,
    actorUserId,
    teamId,
    operation,
    keyHash,
    requestHash
  );

  if (replay) return replay;

  if (booking.version !== input.expectedVersion) {
    throw new StaffLifecycleError(
      409, "Appointment has changed"
    );
  }

  if (
    !booking.supported ||
    booking.disableCancelling ||
    booking.status !== "accepted" ||
    booking.start <= Math.max(now, Date.now())
  ) {
    throw new StaffLifecycleError(
      409, "Appointment cannot be cancelled"
    );
  }

  const before = bookingState(booking);

  const after: StaffBookingState = {
    ...before,
    status: "cancelled",
    version: before.version + 1,
  };

  const changed = await tx.$executeRaw`
    UPDATE "Booking"
    SET
      status = 'cancelled',
      "iCalSequence" = "iCalSequence" + 1,
      "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id = ${booking.bookingId}
      AND status::text = 'accepted'
      AND "iCalSequence" = ${before.version - 1}
      AND "startTime" > (
        clock_timestamp() AT TIME ZONE 'UTC'
      )
  `;

  if (changed !== 1) {
    throw new StaffLifecycleError(
      409, "Appointment has changed"
    );
  }

  const snapshot = {
    start: before.start,
    end: before.end,
    hostUserId: before.hostUserId,
  };

  await recordBookingActivity(tx, {
    teamId,
    bookingId: booking.bookingId,
    eventTypeId: before.eventTypeId,
    type: "cancelled",
    actor: {
      kind: "staff",
      userId: actorUserId,
    },
    bookingVersion: after.version,
    previous: snapshot,
    current: snapshot,
  });

  await recordStaffMutation(
    tx,
    actorUserId,
    operation,
    keyHash,
    requestHash,
    before,
    after,
    reason
  );

  // Existing guest credentials remain valid for reading
  // the cancelled state. No guest token is issued here.
  return after;
}

export interface StaffReschedulingInput
  extends StaffCancellationInput {
  start: number;
}

export function validateStaffRescheduling(
  input: StaffReschedulingInput,
  now: number
): void {
  validateStaffMutation(input, now);

  if (
    !Number.isSafeInteger(input.start) ||
    Math.abs(input.start) > 8.64e15
  ) {
    throw new StaffLifecycleError(
      400, "Invalid appointment time"
    );
  }
}

export async function rescheduleStaffBooking(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  uid: string,
  input: StaffReschedulingInput,
  now: number
): Promise<StaffBookingState> {
  validateStaffRescheduling(input, now);

  const reason = normalizeStaffReason(input.reason);

  const booking = await lockStaffBooking(
    tx, actorUserId, teamId, uid
  );

  const operation = "RESCHEDULE_BOOKING";
  const keyHash = hash(input.idempotencyKey);

  const requestHash = hash(JSON.stringify({
    uid,
    start: input.start,
    expectedVersion: input.expectedVersion,
    reason,
  }));

  const replay = await readStaffReplay(
    tx,
    actorUserId,
    teamId,
    operation,
    keyHash,
    requestHash
  );

  if (replay) return replay;

  if (booking.version !== input.expectedVersion) {
    throw new StaffLifecycleError(
      409, "Appointment has changed"
    );
  }

  const currentTime = Math.max(now, Date.now());

  if (
    !booking.supported ||
    booking.disableRescheduling ||
    booking.status !== "accepted" ||
    booking.start <= currentTime ||
    input.start <= currentTime ||
    input.start === booking.start ||
    input.start - currentTime > 366 * 86400000
  ) {
    throw new StaffLifecycleError(
      409, "Appointment cannot be rescheduled"
    );
  }

  if (
    !Number.isInteger(booking.minimumRescheduleNotice) ||
    booking.minimumRescheduleNotice < 0 ||
    booking.minimumRescheduleNotice > 525600 ||
    booking.start < currentTime +
      booking.minimumRescheduleNotice * 60000
  ) {
    throw new StaffLifecycleError(
      409, "Rescheduling notice restriction"
    );
  }

  if (
    !Number.isInteger(booking.slotInterval) ||
    booking.slotInterval < 5 ||
    booking.slotInterval > 60 ||
    60 % booking.slotInterval !== 0 ||
    input.start % (booking.slotInterval * 60000) !== 0
  ) {
    throw new StaffLifecycleError(
      400, "Invalid appointment slot"
    );
  }

  // Serialize changes to the currently assigned host.
  const hosts = await tx.$queryRaw<{ id: number }[]>`
    SELECT u.id
    FROM users u
    JOIN "BookingHQMembership" m
      ON m."userId" = u.id
    JOIN "Membership" n
      ON n."userId" = u.id
      AND n."teamId" = m."teamId"
    WHERE u.id = ${booking.hostUserId}
      AND m."teamId" = ${teamId}
      AND u.locked = false
      AND m.active = true
      AND n.accepted = true
      AND m."excludedFromDistribution" = false
    FOR UPDATE OF u, m, n
  `;

  if (hosts.length !== 1) {
    throw new StaffLifecycleError(
      409, "Assigned representative unavailable"
    );
  }

  const snapshot = await loadAvailabilitySnapshot(
    tx,
    teamId,
    booking.eventTypeId,
    input.start,
    currentTime,
    input.start,
    booking.bookingId,
    booking.hostUserId
  );

  // Preserve the existing appointment's duration and
  // buffer configuration. Reject incompatible changes
  // instead of silently altering scheduling semantics.
  if (
    snapshot.configuration.durationMinutes * 60000
      !== booking.end - booking.start ||
    snapshot.configuration.beforeBufferMinutes
      !== booking.beforeBuffer ||
    snapshot.configuration.afterBufferMinutes
      !== booking.afterBuffer
  ) {
    throw new StaffLifecycleError(
      409, "Appointment configuration has changed"
    );
  }

  // Do not transfer the customer to a different host.
  // Only the currently assigned host may be selected.
  const candidate = snapshot.candidates.find(
    item => item.userId === booking.hostUserId
  );

  if (!candidate) {
    throw new StaffLifecycleError(
      409, "Assigned representative unavailable"
    );
  }

  const selection = evaluateAvailabilitySnapshot({
    ...snapshot,
    configuration: {
      ...snapshot.configuration,
      mode: snapshot.configuration.accountMode === "SOLO"
        ? "SOLO"
        : "FIXED_HOST",
    },
    priorityUserIds:
      snapshot.configuration.accountMode === "SOLO"
        ? []
        : [booking.hostUserId],
    candidates: [candidate],
  }, input.start);

  if (selection.hostUserId !== booking.hostUserId) {
    throw new StaffLifecycleError(
      409, "Assigned representative unavailable"
    );
  }

  const before = bookingState(booking);

  const after: StaffBookingState = {
    ...before,
    start: selection.start,
    end: selection.end,
    version: before.version + 1,
  };

  const changed = await tx.$executeRaw`
    UPDATE "Booking"
    SET
      "startTime" = (
        to_timestamp(${after.start}::double precision / 1000)
          AT TIME ZONE 'UTC'
      ),
      "endTime" = (
        to_timestamp(${after.end}::double precision / 1000)
          AT TIME ZONE 'UTC'
      ),
      "iCalSequence" = "iCalSequence" + 1,
      "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id = ${booking.bookingId}
      AND status::text = 'accepted'
      AND "iCalSequence" = ${before.version - 1}
      AND "startTime" > (
        clock_timestamp() AT TIME ZONE 'UTC'
      )
      AND to_timestamp(
        ${after.start}::double precision / 1000
      ) > clock_timestamp()
  `;

  if (changed !== 1) {
    throw new StaffLifecycleError(
      409, "Appointment has changed"
    );
  }

  // Extend valid guest credentials where applicable.
  // Staff-only bookings need no guest credential.
  // Never reactivate an expired or revoked credential.
  const expiry = guestCredentialExpiry(
    after.end, currentTime
  );

  await tx.$executeRaw`
    UPDATE "BookingHQGuestCredential"
    SET "expiresAt" = ${expiry}
    WHERE "bookingId" = ${booking.bookingId}
      AND "revokedAt" IS NULL
      AND "expiresAt" > clock_timestamp()
  `;

  await recordBookingActivity(tx, {
    teamId,
    bookingId: booking.bookingId,
    eventTypeId: before.eventTypeId,
    type: "rescheduled",
    actor: {
      kind: "staff",
      userId: actorUserId,
    },
    bookingVersion: after.version,
    previous: {
      start: before.start,
      end: before.end,
      hostUserId: before.hostUserId,
    },
    current: {
      start: after.start,
      end: after.end,
      hostUserId: after.hostUserId,
    },
  });

  await recordStaffMutation(
    tx,
    actorUserId,
    operation,
    keyHash,
    requestHash,
    before,
    after,
    reason
  );

  return after;
}
