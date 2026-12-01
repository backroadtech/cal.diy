import type {
  AccountQueryClient,
} from "./account-access.repository";

import {
  hashGuestToken,
  validGuestToken,
} from "./guest-credential.service";

import {
  PublicEventError,
  validPublicSlug,
} from "./public-event.repository";

export interface AuthorizedGuestBooking {
  bookingId: number;
  uid: string;
  teamId: number;
  eventTypeId: number;
  businessSlug: string;
  eventSlug: string;
  businessName: string;
  title: string;
  hostUserId: number;
  status: string;
  version: number;
  start: number;
  end: number;
  expiresAt: Date;
}

function denied(): never {
  throw new PublicEventError(
    404,
    "Booking not found"
  );
}

export async function authorizeGuestBooking(
  db: AccountQueryClient,
  businessSlug: string,
  eventSlug: string,
  uid: string,
  token: unknown,
  now: number
): Promise<AuthorizedGuestBooking> {
  if (
    process.env.NODE_ENV !== "development" ||
    process.env.BOOKINGHQ_ENABLE_PUBLIC_DEV_API !== "true" ||
    !validPublicSlug(businessSlug) ||
    !validPublicSlug(eventSlug) ||
    typeof uid !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uid) ||
    !validGuestToken(token) ||
    !Number.isSafeInteger(now) ||
    Math.abs(now) > 8.64e15
  ) denied();

  const hash = hashGuestToken(token);

  const rows = await db.$queryRaw<
    AuthorizedGuestBooking[]
  >`
    SELECT
      b.id AS "bookingId",
      b.uid,
      p."teamId",
      p."eventTypeId",
      p."businessSlug",
      p."eventSlug",
      t.name AS "businessName",
      b.title,
      b."userId" AS "hostUserId",
      b.status::text AS status,
      b."iCalSequence" + 1 AS version,
      (
        extract(epoch FROM b."startTime") * 1000
      )::double precision AS start,
      (
        extract(epoch FROM b."endTime") * 1000
      )::double precision AS end,
      c."expiresAt"
    FROM "Booking" b
    JOIN "BookingHQGuestCredential" c
      ON c."bookingId" = b.id
    JOIN "BookingHQPublicEvent" p
      ON p."eventTypeId" = b."eventTypeId"
    JOIN "BookingHQPublicBusiness" pb
      ON pb."teamId" = p."teamId"
      AND pb."businessSlug" = p."businessSlug"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    JOIN "Team" t
      ON t.id = p."teamId"
    WHERE b.uid = ${uid}
      AND p."businessSlug" = ${businessSlug}
      AND p."eventSlug" = ${eventSlug}
      AND c."tokenHash" = ${hash}
      AND c."revokedAt" IS NULL
      AND c."expiresAt" > ${new Date(now)}
      AND b.metadata ->> 'bookingHQCreationMode'
        = 'public-development-v1'
      AND b.status::text IN (
        'accepted',
        'cancelled'
      )
      AND b."userId" IS NOT NULL
  `;

  if (rows.length !== 1) denied();

  const booking = rows[0];

  if (
    !Number.isSafeInteger(booking.start) ||
    !Number.isSafeInteger(booking.end) ||
    booking.end <= booking.start ||
    !Number.isInteger(booking.version) ||
    booking.version < 1
  ) denied();

  return booking;
}

export function guestBookingDetails(
  booking: AuthorizedGuestBooking
) {
  return {
    uid: booking.uid,
    businessSlug: booking.businessSlug,
    eventSlug: booking.eventSlug,
    businessName: booking.businessName,
    title: booking.title,
    status: booking.status,
    version: booking.version,
    start: booking.start,
    end: booking.end,
  };
}
