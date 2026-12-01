import type {
  AccountQueryClient,
} from "./account-access.repository";

export class PublicEventError extends Error {
  constructor(
    public readonly status: 400 | 404,
    message: string
  ) {
    super(message);
    this.name = "PublicEventError";
  }
}

export interface ResolvedPublicEvent {
  teamId: number;
  eventTypeId: number;
  businessSlug: string;
  eventSlug: string;
  businessName: string;
  title: string;
  durationMinutes: number;
  slotInterval: number;
  publicationVersion: number;
  businessVersion: number;
  minimumNoticeMinutes: number;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validPublicSlug(
  value: unknown
): value is string {
  return typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 63 &&
    SLUG.test(value);
}

export async function resolvePublicEvent(
  db: AccountQueryClient,
  businessSlug: string,
  eventSlug: string
): Promise<ResolvedPublicEvent> {
  if (
    !validPublicSlug(businessSlug) ||
    !validPublicSlug(eventSlug)
  ) {
    throw new PublicEventError(404, "Event not found");
  }

  const rows = await db.$queryRaw<
    ResolvedPublicEvent[]
  >`
    SELECT
      p."teamId",
      p."eventTypeId",
      p."businessSlug",
      p."eventSlug",
      t.name AS "businessName",
      e.title,
      e.length AS "durationMinutes",
      COALESCE(e."slotInterval", e.length)
        AS "slotInterval",
      p.version AS "publicationVersion",
      b.version AS "businessVersion",
      e."minimumBookingNotice"
        AS "minimumNoticeMinutes"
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
    WHERE p."businessSlug" = ${businessSlug}
      AND p."eventSlug" = ${eventSlug}
      AND p.enabled = true
      AND b.enabled = true
      AND e.hidden = true
      AND e."seatsPerTimeSlot" IS NULL
      AND e."assignAllTeamMembers" = false
      AND e."requiresConfirmation" = false
      AND e."requiresConfirmationForFreeEmail" = false
      AND e."requiresBookerEmailVerification" = false
      AND e."bookingRequiresAuthentication" = false
      AND e."recurringEvent" IS NULL
      AND e."schedulingType" IS NULL
      AND e."periodType"::text = 'unlimited'
      AND e."offsetStart" = 0
      AND e.price = 0
      AND e."isInstantEvent" = false
      AND e."bookingLimits" IS NULL
      AND e."durationLimits" IS NULL
      AND e."restrictionScheduleId" IS NULL
      AND e."maxActiveBookingsPerBooker" IS NULL
      AND t."bookingLimits" IS NULL
  `;

  if (rows.length !== 1) {
    throw new PublicEventError(404, "Event not found");
  }

  const event = rows[0];

  if (
    !Number.isInteger(event.durationMinutes) ||
    event.durationMinutes < 1 ||
    event.durationMinutes > 1440 ||
    !Number.isInteger(event.slotInterval) ||
    event.slotInterval < 5 ||
    event.slotInterval > 60 ||
    60 % event.slotInterval !== 0 ||
    !Number.isInteger(event.minimumNoticeMinutes) ||
    event.minimumNoticeMinutes < 0 ||
    event.minimumNoticeMinutes > 525600
  ) {
    throw new PublicEventError(404, "Event not found");
  }

  return event;
}

export function publicEventDetails(
  event: ResolvedPublicEvent
) {
  return {
    businessSlug: event.businessSlug,
    eventSlug: event.eventSlug,
    businessName: event.businessName,
    title: event.title,
    durationMinutes: event.durationMinutes,
    slotInterval: event.slotInterval,
  };
}
