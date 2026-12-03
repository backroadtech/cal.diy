import { BadRequestException } from "@nestjs/common";
import type { AccountQueryClient } from "./account-access.repository";
import type { AccountMembership } from "./account-policy";

const ORDERS = ["recent", "upcoming", "oldest"] as const;
const STATUSES = ["all", "accepted", "cancelled"] as const;

type AppointmentOrder = typeof ORDERS[number];
type AppointmentStatus = typeof STATUSES[number];

export interface AppointmentCursor {
  order: AppointmentOrder;
  time: number;
  uid: string;
}

export interface AppointmentFilters {
  limit: number;
  order: AppointmentOrder;
  status: AppointmentStatus;
  staffId: number | null;
  q: string;
  cursor: AppointmentCursor | null;
}

export interface AppointmentSummaryRow {
  uid: string;
  businessId: number;
  title: string;
  eventTypeId: number;
  hostUserId: number | null;
  staffName: string | null;
  customerName: string | null;
  status: string;
  version: number;
  start: number;
  end: number;
  createdAt: Date;
  updatedAt: Date;
  latestActionAt: Date | null;
  latestActionType: string | null;
  latestActionVersion: number | null;
  sortTime: number;
}

function invalid(): never {
  throw new BadRequestException("Invalid appointment query");
}

function positiveInteger(value: unknown, max: number): number {
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]*$/.test(value)
  ) invalid();

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed > max) invalid();

  return parsed;
}

export function parseAppointmentFilters(
  query: Record<string, unknown>
): AppointmentFilters {
  const allowed = [
    "limit", "order", "status", "staffId", "q", "cursor",
  ];

  if (Object.keys(query).some(key => !allowed.includes(key))) {
    invalid();
  }

  const limit = query.limit === undefined
    ? 50
    : positiveInteger(query.limit, 100);

  const order = query.order === undefined
    ? "recent"
    : query.order;

  if (
    typeof order !== "string" ||
    !ORDERS.includes(order as AppointmentOrder)
  ) invalid();

  const status = query.status === undefined
    ? "all"
    : query.status;

  if (
    typeof status !== "string" ||
    !STATUSES.includes(status as AppointmentStatus)
  ) invalid();

  const staffId = query.staffId === undefined
    ? null
    : positiveInteger(query.staffId, 2147483647);

  const q = query.q === undefined ? "" : query.q;

  if (
    typeof q !== "string" ||
    q.length > 100 ||
    q.includes("\u0000")
  ) invalid();

  let cursor: AppointmentCursor | null = null;

  if (query.cursor !== undefined) {
    if (
      typeof query.cursor !== "string" ||
      query.cursor.length > 512 ||
      !/^[A-Za-z0-9_-]+$/.test(query.cursor)
    ) invalid();

    try {
      const decoded = JSON.parse(
        Buffer.from(query.cursor, "base64url")
          .toString("utf8")
      );

      if (
        !decoded ||
        typeof decoded !== "object" ||
        Object.keys(decoded).length !== 3 ||
        decoded.order !== order ||
        !Number.isSafeInteger(decoded.time) ||
        Math.abs(decoded.time) > 8.64e15 ||
        typeof decoded.uid !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(decoded.uid)
      ) invalid();

      cursor = {
        order: decoded.order,
        time: decoded.time,
        uid: decoded.uid,
      };
    } catch {
      invalid();
    }
  }

  return {
    limit,
    order: order as AppointmentOrder,
    status: status as AppointmentStatus,
    staffId,
    q: q.trim(),
    cursor,
  };
}

/**
 * Requires active membership established in the same
 * repeatable-read transaction.
 *
 * Returns one row per appointment. Authorization always
 * uses current host assignment and current business scope.
 *
 * Historical activity is never fabricated.
 */
export async function readAppointments(
  tx: AccountQueryClient,
  member: AccountMembership,
  filters: AppointmentFilters,
  now: number
) {
  const manager =
    member.role === "OWNER" || member.role === "ADMIN";

  const descending = filters.order === "recent";
  const upcoming = filters.order === "upcoming";

  const cursorTime = filters.cursor?.time ?? null;
  const cursorUid = filters.cursor?.uid ?? null;

  const rows = await tx.$queryRaw<AppointmentSummaryRow[]>`
    WITH scoped AS (
      SELECT
        b.uid,
        p."teamId" AS "businessId",
        b.title,
        b."eventTypeId",
        b."userId" AS "hostUserId",
        host.name AS "staffName",
        customer.name AS "customerName",
        b.status::text AS status,
        b."iCalSequence" + 1 AS version,

        (EXTRACT(EPOCH FROM b."startTime") * 1000)
          ::double precision AS start,

        (EXTRACT(EPOCH FROM b."endTime") * 1000)
          ::double precision AS "end",

        b."createdAt" AT TIME ZONE 'UTC' AS "createdAt",

        COALESCE(b."updatedAt", b."createdAt")
          AT TIME ZONE 'UTC' AS "updatedAt",

        latest."occurredAt" AS "latestActionAt",
        latest.type AS "latestActionType",
        latest."bookingVersion" AS "latestActionVersion",

        CASE WHEN ${upcoming}
          THEN (
            EXTRACT(EPOCH FROM b."startTime") * 1000
          )::double precision
          ELSE (
            EXTRACT(EPOCH FROM COALESCE(
              latest."occurredAt",
              COALESCE(b."updatedAt", b."createdAt")
                AT TIME ZONE 'UTC'
            )) * 1000
          )::double precision
        END AS "sortTime"

      FROM "Booking" b

      JOIN "BookingHQEventPolicy" p
        ON p."eventTypeId" = b."eventTypeId"

      JOIN "EventType" e
        ON e.id = p."eventTypeId"
        AND e."teamId" = p."teamId"

      LEFT JOIN users host
        ON host.id = b."userId"

      LEFT JOIN LATERAL (
        SELECT t.name, t.email
        FROM "Attendee" t
        WHERE t."bookingId" = b.id
        ORDER BY t.id
        LIMIT 1
      ) customer ON true

      LEFT JOIN LATERAL (
        SELECT
          a."occurredAt",
          a.type,
          a."bookingVersion"
        FROM "BookingHQActivity" a
        WHERE a."bookingId" = b.id
          AND a."teamId" = p."teamId"
          AND a."eventTypeId" = b."eventTypeId"
        ORDER BY a."bookingVersion" DESC
        LIMIT 1
      ) latest ON true

      WHERE p."teamId" = ${member.teamId}
        AND b."idempotencyKey" LIKE 'bookinghq:%'
        AND b.metadata->>'bookingHQRequestHash' IS NOT NULL

        AND (
          ${manager}
          OR b."userId" = ${member.userId}
        )

        AND (
          ${filters.status} = 'all'
          OR b.status::text = ${filters.status}
        )

        AND (
          ${filters.staffId}::integer IS NULL
          OR b."userId" = ${filters.staffId}::integer
        )

        AND (
          NOT ${upcoming}
          OR (
            b.status::text = 'accepted'
            AND b."startTime" >= (
              to_timestamp(${now}::double precision / 1000)
                AT TIME ZONE 'UTC'
            )
          )
        )

        AND (
          ${filters.q} = ''
          OR strpos(
            lower(COALESCE(customer.name, '')),
            lower(${filters.q})
          ) > 0
          OR strpos(
            lower(COALESCE(customer.email, '')),
            lower(${filters.q})
          ) > 0
          OR strpos(
            lower(b.title),
            lower(${filters.q})
          ) > 0
        )
    )

    SELECT *
    FROM scoped

    WHERE (
      ${cursorTime}::double precision IS NULL

      OR (
        ${descending}
        AND ("sortTime", uid) <
          (
            ${cursorTime}::double precision,
            ${cursorUid}::text
          )
      )

      OR (
        NOT ${descending}
        AND ("sortTime", uid) >
          (
            ${cursorTime}::double precision,
            ${cursorUid}::text
          )
      )
    )

    ORDER BY
      CASE WHEN ${descending}
        THEN "sortTime" END DESC,
      CASE WHEN ${descending}
        THEN uid END DESC,
      CASE WHEN NOT ${descending}
        THEN "sortTime" END ASC,
      CASE WHEN NOT ${descending}
        THEN uid END ASC

    LIMIT ${filters.limit + 1}
  `;

  const page = rows.slice(0, filters.limit);
  const last = page[page.length - 1];

  const nextCursor =
    rows.length > filters.limit && last
      ? Buffer.from(JSON.stringify({
          order: filters.order,
          time: last.sortTime,
          uid: last.uid,
        })).toString("base64url")
      : null;

  const entries = page.map(({ sortTime, ...row }) => ({
    ...row,
    lastChangedAt: row.latestActionAt ?? row.updatedAt,
    lastChangedSource: row.latestActionAt
      ? "recorded_activity"
      : "booking_timestamp",
  }));

  return { entries, nextCursor };
}
