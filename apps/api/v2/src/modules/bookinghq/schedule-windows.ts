import { DateTime, IANAZone } from "luxon";
import type { TimeInterval } from "./host-selection";

export interface WeeklyInterval {
  weekday: number;
  start: string;
  end: string;
}

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function minutes(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

export function parseWeeklyIntervals(
  value: unknown
): WeeklyInterval[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error("Invalid weekly schedule");
  }

  const result: WeeklyInterval[] = [];

  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      !Number.isInteger(item.weekday) ||
      item.weekday < 0 ||
      item.weekday > 6 ||
      typeof item.start !== "string" ||
      typeof item.end !== "string" ||
      !CLOCK.test(item.start) ||
      !(CLOCK.test(item.end) || item.end === "24:00") ||
      minutes(item.end) <= minutes(item.start)
    ) {
      throw new Error("Invalid working interval");
    }

    result.push({
      weekday: item.weekday,
      start: item.start,
      end: item.end,
    });
  }

  return result.sort((a, b) =>
    a.weekday - b.weekday ||
    minutes(a.start) - minutes(b.start)
  );
}

function resolveBoundary(
  day: DateTime,
  clock: string
): number | null {
  const nextDay = clock === "24:00";
  const date = nextDay ? day.plus({ days: 1 }) : day;
  const [hour, minute] = nextDay
    ? [0, 0]
    : clock.split(":").map(Number);

  const local = DateTime.fromObject({
    year: date.year,
    month: date.month,
    day: date.day,
    hour,
    minute,
    second: 0,
    millisecond: 0,
  }, {
    zone: day.zoneName!,
  });

  // Luxon can normalize nonexistent wall-clock times.
  // Reject those rather than silently moving the schedule.
  if (
    !local.isValid ||
    local.year !== date.year ||
    local.month !== date.month ||
    local.day !== date.day ||
    local.hour !== hour ||
    local.minute !== minute
  ) {
    return null;
  }

  // Ambiguous fall-back boundaries are conservatively closed.
  if (local.getPossibleOffsets().length !== 1) {
    return null;
  }

  return local.toMillis();
}

export function buildScheduleWindows(
  timeZone: string,
  intervals: unknown,
  rangeStart: number,
  rangeEnd: number
): TimeInterval[] {
  if (
    typeof timeZone !== "string" ||
    !IANAZone.isValidZone(timeZone) ||
    !Number.isSafeInteger(rangeStart) ||
    !Number.isSafeInteger(rangeEnd) ||
    rangeEnd <= rangeStart ||
    rangeEnd - rangeStart > 367 * 86_400_000
  ) {
    throw new Error("Invalid schedule range");
  }

  const weekly = parseWeeklyIntervals(intervals);

  const first = DateTime.fromMillis(rangeStart, {
    zone: timeZone,
  });

  const last = DateTime.fromMillis(rangeEnd - 1, {
    zone: timeZone,
  });

  if (!first.isValid || !last.isValid) {
    throw new Error("Invalid schedule timestamps");
  }

  const windows: TimeInterval[] = [];

  let day = first.startOf("day");
  const lastDay = last.startOf("day");

  while (day.toMillis() <= lastDay.toMillis()) {
    // Sunday = 0, Monday = 1, Saturday = 6.
    const weekday = day.weekday % 7;

    for (const interval of weekly) {
      if (interval.weekday !== weekday) continue;

      const start = resolveBoundary(day, interval.start);
      const end = resolveBoundary(day, interval.end);

      if (
        start === null ||
        end === null ||
        end <= start
      ) continue;

      if (start < rangeEnd && end > rangeStart) {
        windows.push({ start, end });
      }
    }

    const next = day.plus({ days: 1 }).startOf("day");

    if (!next.isValid || next.toMillis() <= day.toMillis()) {
      throw new Error("Invalid calendar progression");
    }

    day = next;
  }

  return windows.sort((a, b) =>
    a.start - b.start || a.end - b.end
  );
}
