import { recordBookingActivity } from "./activity-recording.service";
import {
  authorizeGuestBooking,
  guestBookingDetails,
} from "./guest-authorization.repository";

import {
  GuestLifecycleError,
} from "./guest-cancellation.service";

import {
  resolvePublicEvent,
  PublicEventError,
} from "./public-event.repository";

import {
  loadAvailabilitySnapshot,
  evaluateAvailabilitySnapshot,
} from "./availability.repository";

import {
  guestCredentialExpiry,
} from "./guest-credential.service";

import type {
  createBookingInTransaction,
} from "./booking-creation.service";

type Transaction =
  Parameters<typeof createBookingInTransaction>[0];

interface RescheduleConfiguration {
  beforeBuffer: number;
  afterBuffer: number;
  minimumRescheduleNotice: number;
  supported: boolean;
}

export interface GuestReschedulingInput {
  start: number;
  expectedVersion: number;
}

export async function rescheduleGuestBooking(
  tx: Transaction,
  businessSlug: string,
  eventSlug: string,
  uid: string,
  token: unknown,
  input: GuestReschedulingInput,
  now: number
) {
  if (
    !input ||
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 1 ||
    input.expectedVersion >= 2147483647 ||
    !Number.isSafeInteger(input.start) ||
    Math.abs(input.start) > 8.64e15 ||
    !Number.isSafeInteger(now) ||
    Math.abs(now) > 8.64e15 ||
    input.start <= now ||
    input.start - now > 366 * 86400000
  ) {
    throw new GuestLifecycleError(
      400,
      "Invalid rescheduling request"
    );
  }

  const preliminary = await authorizeGuestBooking(
    tx,
    businessSlug,
    eventSlug,
    uid,
    token,
    now
  );

  await tx.$queryRaw`
    SELECT 1::int AS locked
    FROM pg_advisory_xact_lock(856, 1)
  `;

  const locked = await tx.$queryRaw<
    { id: number }[]
  >`
    SELECT b.id
    FROM "Booking" b
    JOIN "BookingHQGuestCredential" c
      ON c."bookingId" = b.id
    WHERE b.id = ${preliminary.bookingId}
    FOR UPDATE OF b, c
  `;

  if (locked.length !== 1) {
    throw new PublicEventError(
      404,
      "Booking not found"
    );
  }

  const booking = await authorizeGuestBooking(
    tx,
    businessSlug,
    eventSlug,
    uid,
    token,
    now
  );

  if (
    booking.status !== "accepted" ||
    booking.start <= now
  ) {
    throw new GuestLifecycleError(
      409,
      "Appointment cannot be rescheduled"
    );
  }

  if (
    booking.version === input.expectedVersion &&
    booking.start === input.start
  ) {
    return {
      ...guestBookingDetails(booking),
      replayed: true,
    };
  }

  if (booking.version !== input.expectedVersion) {
    throw new GuestLifecycleError(
      409,
      "Appointment has changed"
    );
  }

  // Lock publication and scheduling configuration
  // before resolving the replacement appointment.
  const publication = await tx.$queryRaw<
    { eventTypeId: number }[]
  >`
    SELECT p."eventTypeId"
    FROM "BookingHQPublicEvent" p
    JOIN "BookingHQPublicBusiness" b
      ON b."teamId" = p."teamId"
      AND b."businessSlug" = p."businessSlug"
    JOIN "BookingHQEventPolicy" policy
      ON policy."eventTypeId" = p."eventTypeId"
      AND policy."teamId" = p."teamId"
    JOIN "BookingHQAccount" a
      ON a."teamId" = p."teamId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    JOIN "Team" t
      ON t.id = p."teamId"
    WHERE p."eventTypeId" = ${booking.eventTypeId}
      AND p."teamId" = ${booking.teamId}
      AND p."businessSlug" = ${businessSlug}
      AND p."eventSlug" = ${eventSlug}
      AND p.enabled = true
      AND b.enabled = true
    FOR SHARE OF p, b, policy, a, e, t
  `;

  if (publication.length !== 1) {
    throw new GuestLifecycleError(
      409,
      "Appointment is not available for rescheduling"
    );
  }

  const event = await resolvePublicEvent(
    tx,
    businessSlug,
    eventSlug
  );

  if (
    event.teamId !== booking.teamId ||
    event.eventTypeId !== booking.eventTypeId
  ) {
    throw new PublicEventError(
      404,
      "Booking not found"
    );
  }

  const configs = await tx.$queryRaw<
    RescheduleConfiguration[]
  >`
    SELECT
      b."bookingHQBeforeBufferMinutes" AS "beforeBuffer",
      b."bookingHQAfterBufferMinutes" AS "afterBuffer",
      COALESCE(
        e."minimumRescheduleNotice", 0
      ) AS "minimumRescheduleNotice",
      (
        b.paid = false
        AND b.location IS NULL
        AND b."destinationCalendarId" IS NULL
        AND b."recurringEventId" IS NULL
        AND COALESCE(e."disableRescheduling", false) = false
        AND e."recurringEvent" IS NULL
        AND e."rescheduleWithSameRoundRobinHost" = false
        AND b."bookingHQBeforeBufferMinutes"
          = e."beforeEventBuffer"
        AND b."bookingHQAfterBufferMinutes"
          = e."afterEventBuffer"
        AND NOT EXISTS (
          SELECT 1
          FROM "BookingReference" r
          WHERE r."bookingId" = b.id
        )
      ) AS supported
    FROM "Booking" b
    JOIN "EventType" e
      ON e.id = b."eventTypeId"
      AND e."teamId" = ${booking.teamId}
    WHERE b.id = ${booking.bookingId}
    FOR SHARE OF e
  `;

  if (
    configs.length !== 1 ||
    !configs[0].supported ||
    booking.end - booking.start !==
      event.durationMinutes * 60000
  ) {
    throw new GuestLifecycleError(
      409,
      "Appointment configuration has changed"
    );
  }

  const config = configs[0];

  if (
    !Number.isSafeInteger(config.minimumRescheduleNotice) ||
    config.minimumRescheduleNotice < 0 ||
    booking.start - now <
      config.minimumRescheduleNotice * 60000
  ) {
    throw new GuestLifecycleError(
      409,
      "Rescheduling notice requirement not met"
    );
  }

  if (
    input.start % (event.slotInterval * 60000) !== 0
  ) {
    throw new GuestLifecycleError(
      400,
      "Appointment is not aligned to the slot interval"
    );
  }

  // Exclude only the authenticated appointment itself.
  const snapshot = await loadAvailabilitySnapshot(
    tx,
    booking.teamId,
    booking.eventTypeId,
    input.start,
    now,
    input.start,
    booking.bookingId
  );

  if (
    snapshot.configuration.beforeBufferMinutes !==
      config.beforeBuffer ||
    snapshot.configuration.afterBufferMinutes !==
      config.afterBuffer
  ) {
    throw new GuestLifecycleError(
      409,
      "Appointment configuration has changed"
    );
  }

  const selection = evaluateAvailabilitySnapshot(
    snapshot,
    input.start
  );

  if (selection.hostUserId === null) {
    throw new GuestLifecycleError(
      409,
      "Requested appointment is unavailable"
    );
  }

  if (
    selection.end - selection.start !==
    booking.end - booking.start
  ) {
    throw new GuestLifecycleError(
      409,
      "Appointment duration has changed"
    );
  }

  const hosts = await tx.$queryRaw<
    { email: string }[]
  >`
    SELECT u.email
    FROM users u
    JOIN "BookingHQMembership" m
      ON m."userId" = u.id
      AND m."teamId" = ${booking.teamId}
    JOIN "Membership" n
      ON n."userId" = u.id
      AND n."teamId" = m."teamId"
    WHERE u.id = ${selection.hostUserId}
      AND u.locked = false
      AND m.active = true
      AND n.accepted = true
      AND m."excludedFromDistribution" = false
    FOR SHARE OF u, m, n
  `;

  if (
    hosts.length !== 1 ||
    !/^bookinghq-.*@example\.invalid$/i.test(
      hosts[0].email
    )
  ) {
    throw new GuestLifecycleError(
      409,
      "Representative is unavailable"
    );
  }

  // All operations remain inside the caller's
  // READ COMMITTED transaction.
  const updated = await tx.$executeRaw`
    UPDATE "Booking"
    SET
      "userId" = ${selection.hostUserId},
      "userPrimaryEmail" = ${hosts[0].email},
      "startTime" = (
        to_timestamp(
          ${selection.start}::double precision / 1000
        ) AT TIME ZONE 'UTC'
      ),
      "endTime" = (
        to_timestamp(
          ${selection.end}::double precision / 1000
        ) AT TIME ZONE 'UTC'
      ),
      "iCalSequence" = "iCalSequence" + 1,
      "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id = ${booking.bookingId}
      AND status::text = 'accepted'
      AND "iCalSequence" = ${input.expectedVersion - 1}
  `;

  if (updated !== 1) {
    throw new GuestLifecycleError(
      409,
      "Appointment has changed"
    );
  }

  const expiresAt = guestCredentialExpiry(
    selection.end,
    now
  );

  const credentialUpdated = await tx.$executeRaw`
    UPDATE "BookingHQGuestCredential"
    SET "expiresAt" = ${expiresAt}
    WHERE "bookingId" = ${booking.bookingId}
      AND "revokedAt" IS NULL
  `;

  if (credentialUpdated !== 1) {
    throw new Error(
      "Guest credential update failed"
    );
  }

  const rescheduled = await authorizeGuestBooking(
    tx,
    businessSlug,
    eventSlug,
    uid,
    token,
    now
  );

  if (
    rescheduled.status !== "accepted" ||
    rescheduled.version !== input.expectedVersion + 1 ||
    rescheduled.start !== selection.start ||
    rescheduled.end !== selection.end ||
    rescheduled.hostUserId !== selection.hostUserId
  ) {
    throw new Error(
      "Rescheduling integrity failure"
    );
  }

  await recordBookingActivity(tx, {
    teamId: booking.teamId,
    bookingId: booking.bookingId,
    eventTypeId: booking.eventTypeId,
    type: "rescheduled",
    actor: { kind: "customer" },
    bookingVersion: rescheduled.version,
    previous: {
      start: booking.start,
      end: booking.end,
      hostUserId: booking.hostUserId,
    },
    current: {
      start: rescheduled.start,
      end: rescheduled.end,
      hostUserId: rescheduled.hostUserId,
    },
  });

  return {
    ...guestBookingDetails(rescheduled),
    replayed: false,
  };
}
