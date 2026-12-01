import { timingSafeEqual } from "node:crypto";

import {
  createBookingInTransaction,
} from "./booking-creation.service";

import {
  resolvePublicEvent,
  PublicEventError,
} from "./public-event.repository";

import {
  deriveGuestToken,
  hashGuestToken,
  guestCredentialExpiry,
  validGuestToken,
} from "./guest-credential.service";

type Transaction =
  Parameters<typeof createBookingInTransaction>[0];

export interface PublicBookingInput {
  start: number;
  name: string;
  email: string;
  timeZone: string;
  requestKey: string;
  notes?: string;
}

interface CredentialRecord {
  bookingId: number;
  tokenHash: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

export async function createPublicBooking(
  tx: Transaction,
  businessSlug: string,
  eventSlug: string,
  input: PublicBookingInput,
  now: number,
  secret: string
) {
  if (
    process.env.NODE_ENV !== "development" ||
    process.env.BOOKINGHQ_ENABLE_PUBLIC_DEV_API !== "true"
  ) {
    throw new PublicEventError(404, "Event not found");
  }

  if (!validGuestToken(secret)) {
    throw new Error("Guest credential service unavailable");
  }

  if (
    !input ||
    !validGuestToken(input.requestKey)
  ) {
    throw new PublicEventError(
      400,
      "Invalid booking request"
    );
  }

  // Use the same transaction-scoped lock as the
  // existing BookingHQ creation service.
  await tx.$queryRaw`
    SELECT 1::int AS locked
    FROM pg_advisory_xact_lock(856, 1)
  `;

  const event = await resolvePublicEvent(
    tx,
    businessSlug,
    eventSlug
  );

  // Hold publication records until transaction completion.
  const publication = await tx.$queryRaw<
    { eventTypeId: number }[]
  >`
    SELECT p."eventTypeId"
    FROM "BookingHQPublicEvent" p
    JOIN "BookingHQPublicBusiness" b
      ON b."teamId" = p."teamId"
      AND b."businessSlug" = p."businessSlug"
    WHERE p."eventTypeId" = ${event.eventTypeId}
      AND p."teamId" = ${event.teamId}
      AND p."businessSlug" = ${businessSlug}
      AND p."eventSlug" = ${eventSlug}
      AND p.version = ${event.publicationVersion}
      AND b.version = ${event.businessVersion}
      AND p.enabled = true
      AND b.enabled = true
    FOR SHARE OF p, b
  `;

  if (publication.length !== 1) {
    throw new PublicEventError(404, "Event not found");
  }

  const result = await createBookingInTransaction(
    tx,
    {
      teamId: event.teamId,
      eventTypeId: event.eventTypeId,
      start: input.start,
      name: input.name,
      email: input.email,
      timeZone: input.timeZone,
      requestKey: input.requestKey,
      notes: input.notes,
    },
    now,
    "public-development"
  );

  const token = deriveGuestToken(
    secret,
    event.teamId,
    event.eventTypeId,
    result.uid,
    input.requestKey
  );

  const tokenHash = hashGuestToken(token);

  const records = await tx.$queryRaw<
    CredentialRecord[]
  >`
    SELECT
      b.id AS "bookingId",
      c."tokenHash",
      c."expiresAt",
      c."revokedAt"
    FROM "Booking" b
    LEFT JOIN "BookingHQGuestCredential" c
      ON c."bookingId" = b.id
    WHERE b.uid = ${result.uid}
      AND b."eventTypeId" = ${event.eventTypeId}
      AND b.metadata ->> 'bookingHQCreationMode'
        = 'public-development-v1'
    FOR UPDATE OF b
  `;

  if (records.length !== 1) {
    throw new Error("Booking credential integrity failure");
  }

  const record = records[0];

  if (result.replayed) {
    if (
      !validGuestToken(record.tokenHash) ||
      !record.expiresAt ||
      record.revokedAt ||
      record.expiresAt.getTime() <= now ||
      !timingSafeEqual(
        Buffer.from(record.tokenHash, "hex"),
        Buffer.from(tokenHash, "hex")
      )
    ) {
      throw new PublicEventError(
        404,
        "Booking credential unavailable"
      );
    }
  } else {
    if (record.tokenHash !== null) {
      throw new Error("Unexpected existing credential");
    }

    const expiresAt = guestCredentialExpiry(
      result.end,
      now
    );

    const inserted = await tx.$executeRaw`
      INSERT INTO "BookingHQGuestCredential" (
        "bookingId",
        "tokenHash",
        "expiresAt"
      )
      VALUES (
        ${record.bookingId},
        ${tokenHash},
        ${expiresAt}
      )
    `;

    if (inserted !== 1) {
      throw new Error("Credential persistence failed");
    }
  }

  return {
    uid: result.uid,
    businessSlug: event.businessSlug,
    eventSlug: event.eventSlug,
    start: result.start,
    end: result.end,
    managementToken: token,
    replayed: result.replayed,
  };
}
