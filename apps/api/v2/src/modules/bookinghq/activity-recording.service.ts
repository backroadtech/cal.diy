import { randomUUID } from "node:crypto";
import type { AccountQueryClient } from "./account-access.repository";

interface ActivityTransaction extends AccountQueryClient {
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
}

export type ActivityType =
  | "booked"
  | "rescheduled"
  | "cancelled"
  | "reassigned";

export type ActivityActor =
  | { kind: "customer" }
  | { kind: "system" }
  | { kind: "staff"; userId: number };

export interface ActivitySnapshot {
  start: number;
  end: number;
  hostUserId: number;
}

export interface RecordActivityInput {
  teamId: number;
  bookingId: number;
  eventTypeId: number;
  type: ActivityType;
  actor: ActivityActor;
  bookingVersion: number;
  previous?: ActivitySnapshot;
  current: ActivitySnapshot;
}

const validId = (value: number): boolean =>
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 2147483647;

const validSnapshot = (
  value: ActivitySnapshot
): boolean =>
  Boolean(
    value &&
    validId(value.hostUserId) &&
    Number.isSafeInteger(value.start) &&
    Number.isSafeInteger(value.end) &&
    Math.abs(value.start) <= 8.64e15 &&
    Math.abs(value.end) <= 8.64e15 &&
    value.end > value.start
  );

/**
 * Record one successful BookingHQ lifecycle transition.
 *
 * Must run inside the same interactive transaction
 * as the corresponding booking mutation.
 *
 * Callers must establish authorization and acquire
 * the existing lifecycle mutation locks first.
 *
 * Never call for failed actions, replays or no-ops.
 * No customer PII, credentials or internal reasons
 * are stored in the activity record.
 */
export async function recordBookingActivity(
  tx: ActivityTransaction,
  input: RecordActivityInput
): Promise<void> {
  if (
    !input ||
    !validId(input.teamId) ||
    !validId(input.bookingId) ||
    !validId(input.eventTypeId) ||
    !validId(input.bookingVersion) ||
    !validSnapshot(input.current) ||
    !input.actor ||
    ![
      "booked",
      "rescheduled",
      "cancelled",
      "reassigned"
    ].includes(input.type) ||
    ![
      "customer",
      "staff",
      "system"
    ].includes(input.actor.kind)
  ) {
    throw new Error("Invalid booking activity");
  }

  if (
    input.type === "booked"
      ? input.previous !== undefined ||
        input.bookingVersion !== 1
      : !input.previous ||
        !validSnapshot(input.previous) ||
        input.bookingVersion < 2
  ) {
    throw new Error("Invalid activity transition");
  }

  const actorUserId =
    input.actor.kind === "staff"
      ? input.actor.userId
      : null;

  if (
    input.actor.kind === "staff" &&
    !validId(input.actor.userId)
  ) {
    throw new Error("Invalid activity actor");
  }

  const previous = input.previous;
  const current = input.current;

  // Derive event title from the actual persisted booking.
  // Require its current version, status, host and times
  // to match the proposed activity before inserting.
  const inserted = await tx.$executeRaw`
    INSERT INTO "BookingHQActivity" (
      id,
      "teamId",
      "bookingId",
      "eventTypeId",
      "eventTitle",
      type,
      "actorKind",
      "actorUserId",
      "bookingVersion",
      "previousStart",
      "previousEnd",
      "previousHostUserId",
      "currentStart",
      "currentEnd",
      "currentHostUserId"
    )
    SELECT
      ${randomUUID()}::uuid,
      p."teamId",
      b.id,
      b."eventTypeId",
      b.title,
      ${input.type},
      ${input.actor.kind},
      ${actorUserId}::integer,
      ${input.bookingVersion}::integer,
      ${previous ? new Date(previous.start) : null}::timestamptz,
      ${previous ? new Date(previous.end) : null}::timestamptz,
      ${previous?.hostUserId ?? null}::integer,
      b."startTime" AT TIME ZONE 'UTC',
      b."endTime" AT TIME ZONE 'UTC',
      b."userId"
    FROM "Booking" b
    JOIN "BookingHQEventPolicy" p
      ON p."eventTypeId" = b."eventTypeId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    WHERE b.id = ${input.bookingId}
      AND p."teamId" = ${input.teamId}
      AND b."eventTypeId" = ${input.eventTypeId}
      AND b."idempotencyKey" LIKE 'bookinghq:%'
      AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
      AND b."iCalSequence" + 1 = ${input.bookingVersion}
      AND b."userId" = ${current.hostUserId}
      AND b."startTime" =
        (to_timestamp(${current.start}::double precision / 1000)
          AT TIME ZONE 'UTC')
      AND b."endTime" =
        (to_timestamp(${current.end}::double precision / 1000)
          AT TIME ZONE 'UTC')
      AND b.status::text =
        ${input.type === "cancelled" ? "cancelled" : "accepted"}
  `;

  if (inserted !== 1) {
    throw new Error("Booking activity persistence failed");
  }
}
