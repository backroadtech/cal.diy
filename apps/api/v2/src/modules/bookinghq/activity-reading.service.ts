import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { AccountQueryClient } from "./account-access.repository";
import type { AccountMembership } from "./account-policy";

const TYPES = [
  "booked",
  "rescheduled",
  "cancelled",
  "reassigned",
] as const;

type ActivityType = typeof TYPES[number];

export interface ActivityCursor {
  occurredAt: string;
  id: string;
}

export interface ActivityFilters {
  limit: number;
  order: "asc" | "desc";
  types: ActivityType[];
  staffId: number | null;
  from: Date | null;
  to: Date | null;
  q: string;
  cursor: ActivityCursor | null;
}

export interface ActivityRow {
  id: string;
  occurredAt: Date;
  bookingUid: string;
  [key: string]: unknown;
}

export interface BookingDetailRow {
  uid: string;
  [key: string]: unknown;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function invalid(): never {
  throw new BadRequestException("Invalid activity query");
}

function positiveInteger(value: unknown, max: number): number {
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]*$/.test(value)
  ) invalid();

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed > max) {
    invalid();
  }

  return parsed;
}

function parseDate(value: unknown): Date | null {
  if (value === undefined) return null;

  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) invalid();

  const date = new Date(value);

  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString() !== value
  ) invalid();

  return date;
}

function decodeCursor(value: unknown): ActivityCursor | null {
  if (value === undefined) return null;

  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) invalid();

  try {
    const decoded = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8")
    );

    if (
      !decoded ||
      typeof decoded !== "object" ||
      Object.keys(decoded).length !== 2 ||
      typeof decoded.id !== "string" ||
      !UUID.test(decoded.id) ||
      !parseDate(decoded.occurredAt)
    ) invalid();

    return {
      id: decoded.id,
      occurredAt: decoded.occurredAt,
    };
  } catch {
    invalid();
  }
}

function encodeCursor(row: ActivityRow): string {
  return Buffer.from(JSON.stringify({
    occurredAt: row.occurredAt.toISOString(),
    id: row.id,
  })).toString("base64url");
}

export function parseActivityFilters(
  query: Record<string, unknown>
): ActivityFilters {
  const allowed = [
    "limit", "order", "types", "staffId",
    "from", "to", "q", "cursor",
  ];

  if (Object.keys(query).some(key => !allowed.includes(key))) {
    invalid();
  }

  const limit = query.limit === undefined
    ? 50
    : positiveInteger(query.limit, 100);

  const order = query.order === undefined
    ? "desc"
    : query.order;

  if (order !== "asc" && order !== "desc") invalid();

  let types: ActivityType[] = [...TYPES];

  if (query.types !== undefined) {
    if (
      typeof query.types !== "string" ||
      query.types.length > 80
    ) invalid();

    const requested = query.types.split(",");

    if (
      requested.some(type =>
        !TYPES.includes(type as ActivityType)
      ) ||
      new Set(requested).size !== requested.length
    ) invalid();

    types = requested as ActivityType[];
  }

  const staffId = query.staffId === undefined
    ? null
    : positiveInteger(query.staffId, 2147483647);

  const from = parseDate(query.from);
  const to = parseDate(query.to);

  if (from && to && from >= to) invalid();

  const q = query.q === undefined ? "" : query.q;

  if (
    typeof q !== "string" ||
    q.length > 100 ||
    q.includes("\u0000")
  ) invalid();

  return {
    limit,
    order,
    types,
    staffId,
    from,
    to,
    q: q.trim(),
    cursor: decodeCursor(query.cursor),
  };
}

function isManager(member: AccountMembership): boolean {
  return member.role === "OWNER" || member.role === "ADMIN";
}

/**
 * The caller must establish active, accepted membership
 * within the same repeatable-read transaction.
 *
 * Authorization uses the booking's CURRENT host, never
 * its historical activity actor or previous host.
 */
export async function readBookingActivity(
  tx: AccountQueryClient,
  member: AccountMembership,
  filters: ActivityFilters,
  bookingUid: string | null = null
) {
  const manager = isManager(member);
  const descending = filters.order === "desc";
  const cursorTime = filters.cursor?.occurredAt ?? null;
  const cursorId = filters.cursor?.id ?? null;
  const types = filters.types.join(",");

  const rows = await tx.$queryRaw<ActivityRow[]>`
    SELECT
      a.id::text AS id,
      b.uid AS "bookingUid",
      a."teamId" AS "businessId",
      a.type,
      a."occurredAt",
      a."bookingVersion",
      jsonb_build_object(
        'kind', a."actorKind",
        'staffId', a."actorUserId",
        'displayName', actor.name
      ) AS actor,
      jsonb_build_object(
        'id', a."eventTypeId",
        'title', a."eventTitle",
        'durationMinutes',
          EXTRACT(EPOCH FROM (
            a."currentEnd" - a."currentStart"
          )) / 60
      ) AS "eventType",
      CASE
        WHEN a."previousStart" IS NULL THEN NULL
        ELSE jsonb_build_object(
          'start', EXTRACT(EPOCH FROM a."previousStart") * 1000,
          'end', EXTRACT(EPOCH FROM a."previousEnd") * 1000,
          'staffId', a."previousHostUserId",
          'staffName', previous_host.name
        )
      END AS previous,
      jsonb_build_object(
        'start', EXTRACT(EPOCH FROM a."currentStart") * 1000,
        'end', EXTRACT(EPOCH FROM a."currentEnd") * 1000,
        'staffId', a."currentHostUserId",
        'staffName', current_host.name
      ) AS current,
      jsonb_build_object(
        'name', customer.name,
        'email', customer.email,
        'timeZone', customer."timeZone"
      ) AS customer
    FROM "BookingHQActivity" a
    JOIN "Booking" b
      ON b.id = a."bookingId"
      AND b."eventTypeId" = a."eventTypeId"
    JOIN "BookingHQEventPolicy" p
      ON p."eventTypeId" = b."eventTypeId"
      AND p."teamId" = a."teamId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    LEFT JOIN users actor
      ON actor.id = a."actorUserId"
    LEFT JOIN users previous_host
      ON previous_host.id = a."previousHostUserId"
    LEFT JOIN users current_host
      ON current_host.id = a."currentHostUserId"
    LEFT JOIN LATERAL (
      SELECT t.name, t.email, t."timeZone"
      FROM "Attendee" t
      WHERE t."bookingId" = b.id
      ORDER BY t.id
      LIMIT 1
    ) customer ON true
    WHERE a."teamId" = ${member.teamId}
      AND b."idempotencyKey" LIKE 'bookinghq:%'
      AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
      AND (${manager} OR b."userId" = ${member.userId})
      AND (
        ${bookingUid}::text IS NULL
        OR b.uid = ${bookingUid}::text
      )
      AND a.type = ANY(string_to_array(${types}, ','))
      AND (
        ${filters.staffId}::integer IS NULL
        OR a."currentHostUserId" = ${filters.staffId}::integer
        OR a."previousHostUserId" = ${filters.staffId}::integer
      )
      AND (
        ${filters.from?.toISOString() ?? null}::timestamptz IS NULL
        OR a."occurredAt" >= ${filters.from?.toISOString() ?? null}::timestamptz
      )
      AND (
        ${filters.to?.toISOString() ?? null}::timestamptz IS NULL
        OR a."occurredAt" < ${filters.to?.toISOString() ?? null}::timestamptz
      )
      AND (
        ${filters.q} = ''
        OR strpos(lower(COALESCE(customer.name, '')), lower(${filters.q})) > 0
        OR strpos(lower(COALESCE(customer.email, '')), lower(${filters.q})) > 0
        OR strpos(lower(a."eventTitle"), lower(${filters.q})) > 0
      )
      AND (
        ${cursorTime}::timestamptz IS NULL
        OR (
          ${descending}
          AND (a."occurredAt", a.id) <
            (${cursorTime}::timestamptz, ${cursorId}::uuid)
        )
        OR (
          NOT ${descending}
          AND (a."occurredAt", a.id) >
            (${cursorTime}::timestamptz, ${cursorId}::uuid)
        )
      )
    ORDER BY
      CASE WHEN ${descending} THEN a."occurredAt" END DESC,
      CASE WHEN ${descending} THEN a.id END DESC,
      CASE WHEN NOT ${descending} THEN a."occurredAt" END ASC,
      CASE WHEN NOT ${descending} THEN a.id END ASC
    LIMIT ${filters.limit + 1}
  `;

  const entries = rows.slice(0, filters.limit);

  return {
    entries,
    nextCursor: rows.length > filters.limit
      ? encodeCursor(entries[entries.length - 1])
      : null,
  };
}

export async function readBookingDetail(
  tx: AccountQueryClient,
  member: AccountMembership,
  uid: string,
  filters: ActivityFilters
) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new NotFoundException("Booking not found");
  }

  const manager = isManager(member);

  const rows = await tx.$queryRaw<BookingDetailRow[]>`
    SELECT
      b.uid,
      p."teamId" AS "businessId",
      b."eventTypeId",
      b.title AS "eventTitle",
      b.status::text AS status,
      b."iCalSequence" + 1 AS version,
      (EXTRACT(EPOCH FROM b."startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM b."endTime") * 1000)
        ::double precision AS "end",
      (EXTRACT(EPOCH FROM (
        b."endTime" - b."startTime"
      )) / 60)::double precision AS "durationMinutes",
      b."userId" AS "staffId",
      host.name AS "staffName",
      customer.name,
      customer.email,
      customer."timeZone",
      b."bookingHQCustomerNotes" AS notes
    FROM "Booking" b
    JOIN "BookingHQEventPolicy" p
      ON p."eventTypeId" = b."eventTypeId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    LEFT JOIN users host ON host.id = b."userId"
    LEFT JOIN LATERAL (
      SELECT t.name, t.email, t."timeZone"
      FROM "Attendee" t
      WHERE t."bookingId" = b.id
      ORDER BY t.id
      LIMIT 1
    ) customer ON true
    WHERE b.uid = ${uid}
      AND p."teamId" = ${member.teamId}
      AND b."idempotencyKey" LIKE 'bookinghq:%'
      AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
      AND (${manager} OR b."userId" = ${member.userId})
    LIMIT 2
  `;

  if (rows.length !== 1) {
    throw new NotFoundException("Booking not found");
  }

  const history = await readBookingActivity(
    tx, member, filters, uid
  );

  return {
    ...rows[0],
    history: history.entries,
    nextHistoryCursor: history.nextCursor,
  };
}
