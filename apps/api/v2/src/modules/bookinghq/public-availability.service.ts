import { DateTime, IANAZone } from "luxon";

import type {
  AccountQueryClient,
} from "./account-access.repository";

import {
  resolvePublicEvent,
  PublicEventError,
} from "./public-event.repository";

import {
  loadAvailabilitySnapshot,
  evaluateAvailabilitySnapshot,
} from "./availability.repository";

const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_DAYS = 7;
const MAX_CANDIDATES = 2200;

export interface PublicAvailabilityInput {
  startDate: string;
  endDate: string;
  timeZone: string;
}

export interface PublicSlot {
  start: number;
  end: number;
}

export interface PublicAvailabilityDay {
  date: string;
  available: boolean;
  slots: PublicSlot[];
}

function invalid(): never {
  throw new PublicEventError(
    400,
    "Invalid availability range"
  );
}

function parseDate(
  value: unknown,
  timeZone: string
): DateTime {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) invalid();

  const date = DateTime.fromISO(value, {
    zone: timeZone,
  }).startOf("day");

  if (
    !date.isValid ||
    date.toISODate() !== value
  ) invalid();

  return date;
}

/**
 * Internal public-calendar service.
 *
 * Caller must provide a consistent REPEATABLE READ
 * database snapshot and bounded transaction timeout.
 *
 * Availability is advisory. Creation must revalidate
 * under the existing scheduling transaction locks.
 */
export async function getPublicAvailability(
  db: AccountQueryClient,
  businessSlug: string,
  eventSlug: string,
  input: PublicAvailabilityInput,
  now: number
) {
  if (
    !input ||
    typeof input.timeZone !== "string" ||
    input.timeZone.length > 100 ||
    !IANAZone.isValidZone(input.timeZone) ||
    !Number.isSafeInteger(now)
  ) invalid();

  const first = parseDate(
    input.startDate,
    input.timeZone
  );

  const last = parseDate(
    input.endDate,
    input.timeZone
  );

  const today = DateTime.fromMillis(now, {
    zone: input.timeZone,
  }).startOf("day");

  if (
    !today.isValid ||
    first.toMillis() < today.toMillis() ||
    last.toMillis() < first.toMillis() ||
    last.toMillis() >= first.plus({
      days: MAX_DAYS,
    }).toMillis() ||
    last.toMillis() > today.plus({
      days: 365,
    }).toMillis()
  ) invalid();

  const event = await resolvePublicEvent(
    db,
    businessSlug,
    eventSlug
  );

  const interval = event.slotInterval * MINUTE;

  const earliest = now +
    event.minimumNoticeMinutes * MINUTE;

  const firstCandidate = Math.ceil(
    Math.max(first.toMillis(), earliest) / interval
  ) * interval;

  const rangeEnd = last.plus({ days: 1 })
    .startOf("day").toMillis();

  const lastCandidate = Math.floor(
    Math.min(rangeEnd - 1, now + 366 * DAY) / interval
  ) * interval;

  const snapshot = firstCandidate <= lastCandidate
    ? await loadAvailabilitySnapshot(
        db,
        event.teamId,
        event.eventTypeId,
        firstCandidate,
        now,
        lastCandidate
      )
    : null;

  const days: PublicAvailabilityDay[] = [];
  let evaluated = 0;
  let day = first;

  while (day.toMillis() <= last.toMillis()) {
    const next = day.plus({
      days: 1,
    }).startOf("day");

    if (
      !next.isValid ||
      next.toMillis() <= day.toMillis()
    ) invalid();

    const slots: PublicSlot[] = [];

    const firstSlot = Math.ceil(
      Math.max(
        day.toMillis(),
        earliest
      ) / interval
    ) * interval;

    for (
      let start = firstSlot;
      start < next.toMillis();
      start += interval
    ) {
      if (start - now > 366 * DAY) {
        continue;
      }

      evaluated += 1;

      if (evaluated > MAX_CANDIDATES) {
        invalid();
      }

      if (!snapshot) {
        continue;
      }

      const result = evaluateAvailabilitySnapshot(
        snapshot,
        start
      );

      if (result.hostUserId !== null) {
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
    businessSlug: event.businessSlug,
    eventSlug: event.eventSlug,
    timeZone: input.timeZone,
    durationMinutes: event.durationMinutes,
    days,
  };
}
