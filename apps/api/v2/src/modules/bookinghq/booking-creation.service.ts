import { recordBookingActivity } from "./activity-recording.service";
import {
  normalizeCustomerNotes,
  customerNotesFingerprint,
} from "./customer-notes";
import type { ActivityActor } from "./activity-recording.service";
import { createHash, randomUUID } from "node:crypto";
import { IANAZone } from "luxon";

import type {
  AccountQueryClient,
} from "./account-access.repository";

import {
  evaluateAvailability,
} from "./availability.repository";

interface BookingTransaction extends AccountQueryClient {
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
}

export type BookingCreationMode =
  "development" | "public-development";

export interface BookingCreationInput {
  teamId: number;
  eventTypeId: number;
  start: number;
  requestKey: string;
  name: string;
  email: string;
  timeZone: string;
  notes?: string;
}

export interface BookingCreationResult {
  uid: string;
  hostUserId: number;
  start: number;
  end: number;
  replayed: boolean;
}

interface ExistingBooking {
  uid: string;
  userId: number | null;
  start: number;
  end: number;
  status: string;
  requestHash: string | null;
}

interface EventConfiguration {
  title: string;
  supported: boolean;
  slotInterval: number;
}

export class BookingCreationError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "BookingCreationError";
  }
}

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const validId = (value: number) =>
  Number.isInteger(value) &&
  value > 0 &&
  value <= 2147483647;

/**
 * Internal development-only booking creation.
 *
 * Requires an interactive READ COMMITTED transaction.
 * No public endpoint, guest authentication, notifications,
 * or external calendar side effects are implemented here.
 */
export async function createBookingInTransaction(
  tx: BookingTransaction,
  input: BookingCreationInput,
  now: number,
  mode: BookingCreationMode = "development",
  activityActor?: ActivityActor
): Promise<BookingCreationResult> {
  if (
    mode !== "development" &&
    mode !== "public-development"
  ) {
    throw new BookingCreationError(
      400,
      "Invalid booking creation mode"
    );
  }

  const publicMode =
    mode === "public-development";

  if (
    publicMode &&
    (
      process.env.NODE_ENV !== "development" ||
      process.env.BOOKINGHQ_ENABLE_PUBLIC_DEV_API !== "true"
    )
  ) {
    throw new BookingCreationError(
      404,
      "Event not found"
    );
  }
  if (
    !input ||
    !validId(input.teamId) ||
    !validId(input.eventTypeId) ||
    !Number.isSafeInteger(input.start) ||
    !Number.isSafeInteger(now) ||
    Math.abs(input.start) > 8.64e15 ||
    Math.abs(now) > 8.64e15 ||
    typeof input.requestKey !== "string" ||
    !(publicMode
      ? /^[a-f0-9]{64}$/.test(input.requestKey)
      : /^[A-Za-z0-9_-]{16,128}$/.test(input.requestKey)) ||
    typeof input.name !== "string" ||
    input.name.trim().length < 1 ||
    input.name.trim().length > 100 ||
    typeof input.email !== "string" ||
    input.email.length > 254 ||
    !/^[a-z0-9._+-]+@example\.invalid$/i.test(input.email) ||
    typeof input.timeZone !== "string" ||
    !IANAZone.isValidZone(input.timeZone)
  ) {
    throw new BookingCreationError(
      400,
      "Invalid development booking request"
    );
  }

  let notes: string | null;

  try {
    notes = normalizeCustomerNotes(input.notes);
  } catch {
    throw new BookingCreationError(400, "Invalid customer notes");
  }

  const name = input.name.trim();
  const email = input.email.toLowerCase();

  const key = "bookinghq:" + digest(JSON.stringify([
    input.teamId,
    input.eventTypeId,
    input.requestKey,
    ...(publicMode ? ["public-development-v1"] : []),
  ]));

  const requestHash = digest(JSON.stringify([
    input.teamId,
    input.eventTypeId,
    input.start,
    name,
    email,
    input.timeZone,
    ...(publicMode ? ["public-development-v1"] : []),
    ...customerNotesFingerprint(notes),
  ]));

  // Conservative MVP serialization across all BookingHQ
  // creation transactions. The PostgreSQL exclusion
  // constraint independently protects native host occupancy.
  await tx.$queryRaw`
    SELECT 1 AS locked
    FROM pg_advisory_xact_lock(856, 1)
  `;

  const configs = await tx.$queryRaw<
    EventConfiguration[]
  >`
    SELECT
      e.title,
      (
        e.hidden = true
        AND e."seatsPerTimeSlot" IS NULL
        AND e."assignAllTeamMembers" = false
        AND e."requiresConfirmation" = false
        AND e."recurringEvent" IS NULL
        AND e."schedulingType" IS NULL
        AND e."periodType"::text = 'unlimited'
        AND e."offsetStart" = 0
      ) AS supported,
      COALESCE(e."slotInterval", e.length) AS "slotInterval"
    FROM "BookingHQAccount" a
    JOIN "BookingHQEventPolicy" p
      ON p."teamId" = a."teamId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = a."teamId"
    WHERE a."teamId" = ${input.teamId}
      AND e.id = ${input.eventTypeId}
    FOR UPDATE OF a, p, e
  `;

  if (configs.length !== 1) {
    throw new BookingCreationError(404, "Event not found");
  }

  const existing = await tx.$queryRaw<
    ExistingBooking[]
  >`
    SELECT
      uid,
      "userId",
      status::text AS status,
      (EXTRACT(EPOCH FROM "startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM "endTime") * 1000)
        ::double precision AS "end",
      metadata->>'bookingHQRequestHash' AS "requestHash"
    FROM "Booking"
    WHERE "idempotencyKey" = ${key}
      AND "eventTypeId" = ${input.eventTypeId}
  `;

  if (existing.length === 1) {
    const previous = existing[0];

    if (
      previous.requestHash !== requestHash ||
      previous.userId === null ||
      previous.status !== "accepted"
    ) {
      throw new BookingCreationError(
        409,
        "Booking request cannot be replayed"
      );
    }

    return {
      uid: previous.uid,
      hostUserId: previous.userId,
      start: previous.start,
      end: previous.end,
      replayed: true,
    };
  }

  const config = configs[0];

  if (
    !config.supported ||
    !Number.isInteger(config.slotInterval) ||
    config.slotInterval < 5 ||
    config.slotInterval > 60 ||
    60 % config.slotInterval !== 0
  ) {
    throw new BookingCreationError(
      400,
      "Unsupported development event configuration"
    );
  }

  if (input.start % (config.slotInterval * 60000) !== 0) {
    throw new BookingCreationError(
      400,
      "Appointment is not aligned to the slot interval"
    );
  }

  const selection = await evaluateAvailability(
    tx,
    input.teamId,
    input.eventTypeId,
    input.start,
    now
  );

  if (selection.hostUserId === null) {
    throw new BookingCreationError(
      409,
      "Requested appointment is unavailable"
    );
  }

  const uid = randomUUID();
  const iCalUID = `${uid}@bookinghq.invalid`;
  const password = randomUUID();

  const metadata = JSON.stringify({
    bookingHQRequestHash: requestHash,
    ...(publicMode
      ? { bookingHQCreationMode: "public-development-v1" }
      : {}),
  });

  const inserted = await tx.$queryRaw<
    { id: number }[]
  >`
    INSERT INTO "Booking" (
      uid,
      "idempotencyKey",
      "userId",
      "eventTypeId",
      "userPrimaryEmail",
      title,
      "startTime",
      "endTime",
      status,
      "createdAt",
      "updatedAt",
      paid,
      "isRecorded",
      "iCalUID",
      "iCalSequence",
      "oneTimePassword",
      "bookingHQCustomerNotes",
      metadata
    )
    SELECT
      ${uid},
      ${key},
      u.id,
      ${input.eventTypeId},
      u.email,
      ${config.title},
      to_timestamp(${selection.start}::double precision / 1000)
        AT TIME ZONE 'UTC',
      to_timestamp(${selection.end}::double precision / 1000)
        AT TIME ZONE 'UTC',
      'accepted',
      CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
      CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
      false,
      false,
      ${iCalUID},
      0,
      ${password},
      ${notes}::text,
      ${metadata}::jsonb
    FROM users u
    WHERE u.id = ${selection.hostUserId}
    RETURNING id
  `;

  if (inserted.length !== 1) {
    throw new Error("Booking persistence failed");
  }

  const attendees = await tx.$executeRaw`
    INSERT INTO "Attendee" (
      "bookingId",
      name,
      email,
      "timeZone",
      locale
    )
    VALUES (
      ${inserted[0].id},
      ${name},
      ${email},
      ${input.timeZone},
      'en'
    )
  `;

  if (attendees !== 1) {
    throw new Error("Attendee persistence failed");
  }

  await recordBookingActivity(tx, {
    teamId: input.teamId,
    bookingId: inserted[0].id,
    eventTypeId: input.eventTypeId,
    type: "booked",
    actor: publicMode
      ? { kind: "customer" }
      : activityActor ?? { kind: "system" },
    bookingVersion: 1,
    current: {
      start: selection.start,
      end: selection.end,
      hostUserId: selection.hostUserId,
    },
  });

  return {
    uid,
    hostUserId: selection.hostUserId,
    start: selection.start,
    end: selection.end,
    replayed: false,
  };
}
