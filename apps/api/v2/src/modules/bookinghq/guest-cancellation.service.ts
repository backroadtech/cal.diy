import { recordBookingActivity } from "./activity-recording.service";
import {
  authorizeGuestBooking,
  guestBookingDetails,
} from "./guest-authorization.repository";

import {
  PublicEventError,
} from "./public-event.repository";

import type {
  createBookingInTransaction,
} from "./booking-creation.service";

type Transaction =
  Parameters<typeof createBookingInTransaction>[0];

export class GuestLifecycleError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "GuestLifecycleError";
  }
}

export async function cancelGuestBooking(
  tx: Transaction,
  businessSlug: string,
  eventSlug: string,
  uid: string,
  token: unknown,
  expectedVersion: number,
  now: number
) {
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion > 2147483647
  ) {
    throw new GuestLifecycleError(
      400,
      "Invalid appointment version"
    );
  }

  // Reject invalid credentials before acquiring
  // the global scheduling mutation lock.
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

  // Lock booking and credential records before
  // revalidating authorization and appointment state.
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

  // Already cancelled: return the existing state
  // without changing the appointment again.
  if (booking.status === "cancelled") {
    return {
      ...guestBookingDetails(booking),
      replayed: true,
    };
  }

  if (
    booking.status !== "accepted" ||
    booking.start <= now
  ) {
    throw new GuestLifecycleError(
      409,
      "Appointment cannot be cancelled"
    );
  }

  if (booking.version !== expectedVersion) {
    throw new GuestLifecycleError(
      409,
      "Appointment has changed"
    );
  }

  // Fail closed for configurations whose native
  // lifecycle semantics are not implemented yet.
  const eligible = await tx.$queryRaw<
    { id: number }[]
  >`
    SELECT b.id
    FROM "Booking" b
    JOIN "EventType" e
      ON e.id = b."eventTypeId"
      AND e."teamId" = ${booking.teamId}
    WHERE b.id = ${booking.bookingId}
      AND b.paid = false
      AND b.location IS NULL
      AND COALESCE(e."disableCancelling", false) = false
      AND e."recurringEvent" IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "BookingReference" r
        WHERE r."bookingId" = b.id
      )
    FOR SHARE OF e
  `;

  if (eligible.length !== 1) {
    throw new GuestLifecycleError(
      409,
      "Appointment cannot be cancelled"
    );
  }

  const updated = await tx.$executeRaw`
    UPDATE "Booking"
    SET
      status = 'cancelled',
      "iCalSequence" = "iCalSequence" + 1,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE id = ${booking.bookingId}
      AND status::text = 'accepted'
      AND "iCalSequence" = ${expectedVersion - 1}
  `;

  if (updated !== 1) {
    throw new GuestLifecycleError(
      409,
      "Appointment has changed"
    );
  }

  const cancelled = await authorizeGuestBooking(
    tx,
    businessSlug,
    eventSlug,
    uid,
    token,
    now
  );

  if (
    cancelled.status !== "cancelled" ||
    cancelled.version !== expectedVersion + 1
  ) {
    throw new Error(
      "Cancellation integrity failure"
    );
  }

  await recordBookingActivity(tx, {
    teamId: booking.teamId,
    bookingId: booking.bookingId,
    eventTypeId: booking.eventTypeId,
    type: "cancelled",
    actor: { kind: "customer" },
    bookingVersion: cancelled.version,
    previous: {
      start: booking.start,
      end: booking.end,
      hostUserId: booking.hostUserId,
    },
    current: {
      start: cancelled.start,
      end: cancelled.end,
      hostUserId: cancelled.hostUserId,
    },
  });

  return {
    ...guestBookingDetails(cancelled),
    replayed: false,
  };
}
