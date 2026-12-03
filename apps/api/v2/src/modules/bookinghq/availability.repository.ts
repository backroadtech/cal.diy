import type {
  AccountQueryClient,
} from "./account-access.repository";

import {
  selectHost,
  type CandidateHost,
  type HostOccupancy,
  type HostSelectionResult,
  type HostTimeOff,
} from "./host-selection";

import type {
  DistributionMode,
} from "./distribution-mutation.service";

import {
  buildScheduleWindows,
} from "./schedule-windows";

interface EventConfiguration {
  accountMode: "SOLO" | "TEAM";
  mode: DistributionMode;
  accountHostId: number;
  version: number;
  durationMinutes: number;
  minimumNoticeMinutes: number;
  beforeBufferMinutes: number;
  afterBufferMinutes: number;
}

interface ScheduleRecord {
  userId: number;
  teamId: number;
  active: boolean;
  accepted: boolean;
  locked: boolean;
  excluded: boolean;
  timeZone: string | null;
  intervals: unknown;
  minimumNoticeMinutes: number | null;
  bookingWindowDays: number | null;
}

export interface AvailabilityResult
  extends HostSelectionResult {
  policyVersion: number;
  start: number;
  end: number;
}

export class AvailabilityError extends Error {
  constructor(
    public readonly status: 400 | 404,
    message: string
  ) {
    super(message);
    this.name = "AvailabilityError";
  }
}

function validId(value: number): boolean {
  return Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;
}

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Internal availability evaluation only.
 *
 * Caller must provide a consistent database snapshot.
 * Booking creation must independently acquire host locks
 * and revalidate availability before committing.
 *
 * This function does not authorize public access,
 * publish hidden event types, or create bookings.
 */
export async function loadAvailabilitySnapshot(
  db: AccountQueryClient,
  teamId: number,
  eventTypeId: number,
  start: number,
  now: number,
  lastStart: number = start,
  excludeBookingId?: number,
  assignedHostId?: number
) {
  if (
    excludeBookingId !== undefined &&
    (
      !Number.isSafeInteger(excludeBookingId) ||
      excludeBookingId < 1 ||
      excludeBookingId > 2147483647
    )
  ) {
    throw new AvailabilityError(
      400,
      "Invalid appointment exclusion"
    );
  }

  if (
    assignedHostId !== undefined &&
    !validId(assignedHostId)
  ) {
    throw new AvailabilityError(
      400, "Invalid assigned representative"
    );
  }

  if (!validId(teamId) || !validId(eventTypeId)) {
    throw new AvailabilityError(404, "Event not found");
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(now) ||
    Math.abs(start) > 8.64e15 ||
    Math.abs(now) > 8.64e15 ||
    !Number.isSafeInteger(lastStart) ||
    start < now ||
    lastStart < start ||
    lastStart - start > 8 * DAY ||
    lastStart - now > 366 * DAY
  ) {
    throw new AvailabilityError(400, "Invalid appointment time");
  }

  const configurations = await db.$queryRaw<
    EventConfiguration[]
  >`
    SELECT
      a.mode::text AS "accountMode",
      p.mode::text AS mode,
      a."hostUserId" AS "accountHostId",
      p.version,
      e.length AS "durationMinutes",
      e."minimumBookingNotice" AS "minimumNoticeMinutes",
      e."beforeEventBuffer" AS "beforeBufferMinutes",
      e."afterEventBuffer" AS "afterBufferMinutes"
    FROM "BookingHQEventPolicy" p
    JOIN "BookingHQAccount" a
      ON a."teamId" = p."teamId"
    JOIN "EventType" e
      ON e.id = p."eventTypeId"
      AND e."teamId" = p."teamId"
    WHERE p."teamId" = ${teamId}
      AND p."eventTypeId" = ${eventTypeId}
  `;

  if (configurations.length !== 1) {
    throw new AvailabilityError(404, "Event not found");
  }

  const configuration = configurations[0];

  for (const value of [
    configuration.durationMinutes,
    configuration.beforeBufferMinutes,
    configuration.afterBufferMinutes,
  ]) {
    if (!Number.isInteger(value) || value < 0 || value > 1440) {
      throw new Error("Invalid persisted event configuration");
    }
  }

  if (configuration.durationMinutes === 0) {
    throw new Error("Invalid persisted duration");
  }

  const end = start +
    configuration.durationMinutes * MINUTE;

  const bufferedStart = start -
    configuration.beforeBufferMinutes * MINUTE;

  const rangeEnd = lastStart +
    configuration.durationMinutes * MINUTE;

  const bufferedEnd = rangeEnd +
    configuration.afterBufferMinutes * MINUTE;

  const priorities = await db.$queryRaw<
    { userId: number }[]
  >`
    SELECT "userId"
    FROM "BookingHQPriority"
    WHERE "teamId" = ${teamId}
      AND "eventTypeId" = ${eventTypeId}
    ORDER BY rank
  `;

  const priorityUserIds =
    priorities.map(row => row.userId);

  const schedules = await db.$queryRaw<
    ScheduleRecord[]
  >`
    SELECT
      m."userId",
      m."teamId",
      m.active,
      n.accepted,
      u.locked,
      m."excludedFromDistribution" AS excluded,
      s."timeZone",
      s.intervals,
      s."minimumNoticeMinutes",
      s."bookingWindowDays"
    FROM "BookingHQMembership" m
    JOIN "Membership" n
      ON n."teamId" = m."teamId"
      AND n."userId" = m."userId"
    JOIN users u
      ON u.id = m."userId"
    LEFT JOIN "BookingHQSchedule" s
      ON s."teamId" = m."teamId"
      AND s."userId" = m."userId"
    WHERE m."teamId" = ${teamId}
    ORDER BY m."userId"
  `;

  if (
    assignedHostId !== undefined &&
    configuration.accountMode === "SOLO" &&
    assignedHostId !== configuration.accountHostId
  ) {
    throw new AvailabilityError(
      404, "Assigned representative not found"
    );
  }

  const selectedIds = new Set(
    assignedHostId !== undefined
      ? [assignedHostId]
      : configuration.mode === "SOLO"
        ? [configuration.accountHostId]
        : priorityUserIds
  );

  const candidates: CandidateHost[] = schedules
    .filter(row => selectedIds.has(row.userId))
    .map(row => ({
      userId: row.userId,
      teamId: row.teamId,
      active: row.active,
      accepted: row.accepted,
      locked: row.locked,
      excluded: row.excluded,
      minimumNoticeMinutes:
        row.minimumNoticeMinutes ?? 60,
      bookingWindowDays:
        row.bookingWindowDays ?? 60,
      availableWindows: row.timeZone === null
        ? []
        : buildScheduleWindows(
            row.timeZone,
            row.intervals,
            start,
            rangeEnd
          ),
    }));

  // Native Booking timestamps are stored as UTC
  // timestamps without time zone.
  //
  // Do not restrict bookings to the selected business.
  // A person's existing appointments block that person
  // across all businesses.
  const occupancy = await db.$queryRaw<
    HostOccupancy[]
  >`
    SELECT
      b."userId",
      (
        EXTRACT(EPOCH FROM b."startTime") * 1000
        - b."bookingHQBeforeBufferMinutes" * 60000.0
      )::double precision AS start,
      (
        EXTRACT(EPOCH FROM b."endTime") * 1000
        + b."bookingHQAfterBufferMinutes" * 60000.0
      )::double precision AS "end"
    FROM "Booking" b
    WHERE (
        ${excludeBookingId ?? null}::integer IS NULL
        OR b.id <> ${excludeBookingId ?? null}::integer
      )
      AND b.status IN (
      'accepted', 'pending', 'awaiting_host'
    )
      AND EXISTS (
        SELECT 1
        FROM "BookingHQMembership" m
        WHERE m."teamId" = ${teamId}
          AND m."userId" = b."userId"
      )
      AND (
        EXTRACT(EPOCH FROM b."startTime") * 1000
        - b."bookingHQBeforeBufferMinutes" * 60000.0
      ) < ${bufferedEnd}::double precision
      AND (
        EXTRACT(EPOCH FROM b."endTime") * 1000
        + b."bookingHQAfterBufferMinutes" * 60000.0
      ) > ${bufferedStart}::double precision
  `;

  const timeOff = await db.$queryRaw<
    HostTimeOff[]
  >`
    SELECT
      t."userId",
      t."teamId",
      t.scope::text AS scope,
      (
        EXTRACT(EPOCH FROM t."startTime") * 1000
      )::double precision AS start,
      (
        EXTRACT(EPOCH FROM t."endTime") * 1000
      )::double precision AS "end"
    FROM "BookingHQTimeOff" t
    WHERE (
      t.scope = 'PERSONAL' OR
      t."teamId" = ${teamId}
    )
      AND EXISTS (
        SELECT 1
        FROM "BookingHQMembership" m
        WHERE m."teamId" = ${teamId}
          AND m."userId" = t."userId"
      )
      AND t."startTime" <
        to_timestamp(${bufferedEnd}::double precision / 1000)
      AND t."endTime" >
        to_timestamp(${bufferedStart}::double precision / 1000)
  `;

  return {
    teamId,
    configuration,
    priorityUserIds,
    candidates,
    occupancy: occupancy.filter(
      row => selectedIds.has(row.userId)
    ),
    timeOff: timeOff.filter(
      row => selectedIds.has(row.userId)
    ),
    firstStart: start,
    lastStart,
    now,
  };
}

export type AvailabilitySnapshot =
  Awaited<ReturnType<typeof loadAvailabilitySnapshot>>;

export function evaluateAvailabilitySnapshot(
  snapshot: AvailabilitySnapshot,
  start: number
): AvailabilityResult {
  if (
    !Number.isSafeInteger(start) ||
    start < snapshot.firstStart ||
    start > snapshot.lastStart
  ) {
    throw new AvailabilityError(
      400,
      "Invalid appointment time"
    );
  }

  const {
    teamId,
    configuration,
    priorityUserIds,
    candidates,
    occupancy,
    timeOff,
    now,
  } = snapshot;

  const end = start +
    configuration.durationMinutes * MINUTE;

  const result = selectHost({
    teamId,
    accountMode: configuration.accountMode,
    mode: configuration.mode,
    accountHostId: configuration.accountHostId,
    priorityUserIds,
    now,
    start,
    durationMinutes: configuration.durationMinutes,
    beforeBufferMinutes: configuration.beforeBufferMinutes,
    afterBufferMinutes: configuration.afterBufferMinutes,
    minimumNoticeMinutes: configuration.minimumNoticeMinutes,
    bookingWindowDays: 366,
    candidates,
    occupancy,
    timeOff,
  });

  return {
    ...result,
    policyVersion: configuration.version,
    start,
    end,
  };
}

export async function evaluateAvailability(
  db: AccountQueryClient,
  teamId: number,
  eventTypeId: number,
  start: number,
  now: number
): Promise<AvailabilityResult> {
  const snapshot = await loadAvailabilitySnapshot(
    db,
    teamId,
    eventTypeId,
    start,
    now
  );

  return evaluateAvailabilitySnapshot(
    snapshot,
    start
  );
}
