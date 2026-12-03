import { DateTime, IANAZone } from "luxon";
import type { MutationTransaction } from "./distribution-mutation.service";

import {
  StaffLifecycleError,
  lockStaffBooking,
} from "./staff-lifecycle.service";

import {
  loadAvailabilitySnapshot,
  evaluateAvailabilitySnapshot,
} from "./availability.repository";

const MINUTE = 60000;
const DAY = 86400000;

export interface StaffAvailabilityQuery {
  startDate: string;
  endDate: string;
  timeZone: string;
  expectedVersion: number;
}

export interface StaffAvailabilityDay {
  date: string;
  available: boolean;
  slots: { start: number; end: number }[];
}

function invalid(): never {
  throw new StaffLifecycleError(
    400, "Invalid availability request"
  );
}

export function parseStaffAvailabilityQuery(
  query: Record<string, unknown>
): StaffAvailabilityQuery {
  const allowed = [
    "startDate",
    "endDate",
    "timeZone",
    "expectedVersion",
  ];

  if (
    Object.keys(query).length !== allowed.length ||
    Object.keys(query).some(key => !allowed.includes(key))
  ) invalid();

  const {
    startDate,
    endDate,
    timeZone,
    expectedVersion,
  } = query;

  if (
    typeof startDate !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
    typeof endDate !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
    typeof timeZone !== "string" ||
    timeZone.length > 100 ||
    !IANAZone.isValidZone(timeZone) ||
    typeof expectedVersion !== "string" ||
    !/^[1-9][0-9]{0,9}$/.test(expectedVersion) ||
    Number(expectedVersion) >= 2147483647
  ) invalid();

  return {
    startDate,
    endDate,
    timeZone,
    expectedVersion: Number(expectedVersion),
  };
}

export async function getStaffAvailability(
  tx: MutationTransaction,
  actorUserId: number,
  teamId: number,
  uid: string,
  input: StaffAvailabilityQuery,
  now: number
) {
  const first = DateTime.fromISO(input.startDate, {
    zone: input.timeZone,
  }).startOf("day");

  const last = DateTime.fromISO(input.endDate, {
    zone: input.timeZone,
  }).startOf("day");

  const today = DateTime.fromMillis(now, {
    zone: input.timeZone,
  }).startOf("day");

  if (
    !first.isValid ||
    !last.isValid ||
    !today.isValid ||
    first.toISODate() !== input.startDate ||
    last.toISODate() !== input.endDate ||
    first.toMillis() < today.toMillis() ||
    last.toMillis() < first.toMillis() ||
    last.toMillis() >= first.plus({ days: 7 }).toMillis() ||
    last.toMillis() > today.plus({ days: 365 }).toMillis()
  ) invalid();

  const booking = await lockStaffBooking(
    tx, actorUserId, teamId, uid
  );

  if (booking.version !== input.expectedVersion) {
    throw new StaffLifecycleError(
      409, "Appointment has changed"
    );
  }

  const currentTime = Math.max(now, Date.now());

  if (
    !booking.supported ||
    booking.disableRescheduling ||
    booking.status !== "accepted" ||
    booking.start <= currentTime ||
    !Number.isInteger(booking.minimumRescheduleNotice) ||
    booking.minimumRescheduleNotice < 0 ||
    booking.minimumRescheduleNotice > 525600 ||
    booking.start < currentTime +
      booking.minimumRescheduleNotice * MINUTE
  ) {
    throw new StaffLifecycleError(
      409, "Appointment cannot be rescheduled"
    );
  }

  if (
    !Number.isInteger(booking.slotInterval) ||
    booking.slotInterval < 5 ||
    booking.slotInterval > 60 ||
    60 % booking.slotInterval !== 0
  ) {
    throw new StaffLifecycleError(
      409, "Invalid appointment configuration"
    );
  }

  const interval = booking.slotInterval * MINUTE;

  const rangeEnd = last.plus({ days: 1 })
    .startOf("day").toMillis();

  const firstCandidate = Math.ceil(
    Math.max(first.toMillis(), currentTime + 1) / interval
  ) * interval;

  const lastCandidate = Math.floor(
    Math.min(rangeEnd - 1, currentTime + 366 * DAY)
      / interval
  ) * interval;

  const snapshot = firstCandidate <= lastCandidate
    ? await loadAvailabilitySnapshot(
        tx,
        teamId,
        booking.eventTypeId,
        firstCandidate,
        currentTime,
        lastCandidate,
        booking.bookingId,
        booking.hostUserId
      )
    : null;

  if (
    snapshot &&
    (
      snapshot.configuration.durationMinutes * MINUTE
        !== booking.end - booking.start ||
      snapshot.configuration.beforeBufferMinutes
        !== booking.beforeBuffer ||
      snapshot.configuration.afterBufferMinutes
        !== booking.afterBuffer
    )
  ) {
    throw new StaffLifecycleError(
      409, "Appointment configuration has changed"
    );
  }

  const assigned = snapshot
    ? snapshot.candidates.find(
        item => item.userId === booking.hostUserId
      )
    : undefined;

  const fixedSnapshot = snapshot && assigned
    ? {
        ...snapshot,
        configuration: {
          ...snapshot.configuration,
          mode: snapshot.configuration.accountMode === "SOLO"
            ? "SOLO" as const
            : "FIXED_HOST" as const,
        },
        priorityUserIds:
          snapshot.configuration.accountMode === "SOLO"
            ? []
            : [booking.hostUserId],
        candidates: [assigned],
      }
    : null;

  const days: StaffAvailabilityDay[] = [];

  let day = first;
  let evaluated = 0;

  while (day.toMillis() <= last.toMillis()) {
    const next = day.plus({ days: 1 }).startOf("day");

    if (
      !next.isValid ||
      next.toMillis() <= day.toMillis()
    ) invalid();

    const slots: { start: number; end: number }[] = [];

    const firstSlot = Math.ceil(
      Math.max(day.toMillis(), currentTime + 1) / interval
    ) * interval;

    for (
      let start = firstSlot;
      start < next.toMillis() && start <= lastCandidate;
      start += interval
    ) {
      evaluated++;

      if (evaluated > 2200) invalid();

      if (!fixedSnapshot || start === booking.start) {
        continue;
      }

      const result = evaluateAvailabilitySnapshot(
        fixedSnapshot, start
      );

      if (result.hostUserId === booking.hostUserId) {
        slots.push({
          start: result.start,
          end: result.end,
        });
      }
    }

    days.push({
      date: day.toISODate()!,
      available: slots.length > 0,
      slots,
    });

    day = next;
  }

  return {
    uid: booking.uid,
    businessId: booking.businessId,
    version: booking.version,
    hostUserId: booking.hostUserId,
    timeZone: input.timeZone,
    durationMinutes: (booking.end - booking.start) / MINUTE,
    days,
  };
}
