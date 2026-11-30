import { describe, expect, it } from "vitest";

import {
  buildScheduleWindows,
  parseWeeklyIntervals,
} from "./schedule-windows";

const utc = (value: string) => Date.parse(value);

function window(start: string, end: string) {
  return {
    start: utc(start),
    end: utc(end),
  };
}

function day(
  zone: string,
  date: string,
  weekday: number,
  start = "09:00",
  end = "17:00"
) {
  const from = utc(`${date}T00:00:00Z`);

  return buildScheduleWindows(
    zone,
    [{ weekday, start, end }],
    from,
    from + 86_400_000
  );
}

describe("BookingHQ schedule windows", () => {
  it("converts Chicago winter working hours", () => {
    expect(day("America/Chicago", "2026-12-01", 2))
      .toEqual([
        window(
          "2026-12-01T15:00:00Z",
          "2026-12-01T23:00:00Z"
        ),
      ]);
  });

  it("converts Chicago summer working hours", () => {
    expect(day("America/Chicago", "2026-07-07", 2))
      .toEqual([
        window(
          "2026-07-07T14:00:00Z",
          "2026-07-07T22:00:00Z"
        ),
      ]);
  });

  it("converts Manila working hours", () => {
    expect(day("Asia/Manila", "2026-12-01", 2))
      .toEqual([
        window(
          "2026-12-01T01:00:00Z",
          "2026-12-01T09:00:00Z"
        ),
      ]);
  });

  it("supports UTC schedules", () => {
    expect(day("UTC", "2026-12-01", 2))
      .toEqual([
        window(
          "2026-12-01T09:00:00Z",
          "2026-12-01T17:00:00Z"
        ),
      ]);
  });

  it("honors the local weekday", () => {
    expect(day("America/Chicago", "2026-12-01", 3))
      .toEqual([]);
  });

  it("supports Sunday as weekday zero", () => {
    expect(day("UTC", "2026-12-06", 0))
      .toHaveLength(1);
  });

  it("supports midnight as the end of an interval", () => {
    expect(day("UTC", "2026-12-01", 2, "22:00", "24:00"))
      .toEqual([
        window(
          "2026-12-01T22:00:00Z",
          "2026-12-02T00:00:00Z"
        ),
      ]);
  });

  it("handles the spring daylight saving transition", () => {
    expect(day("America/Chicago", "2026-03-08", 0, "01:00", "04:00"))
      .toEqual([
        window(
          "2026-03-08T07:00:00Z",
          "2026-03-08T09:00:00Z"
        ),
      ]);
  });

  it("closes nonexistent spring transition boundaries", () => {
    expect(day("America/Chicago", "2026-03-08", 0, "02:30", "04:00"))
      .toEqual([]);
  });

  it("handles the fall daylight saving transition", () => {
    expect(day("America/Chicago", "2026-11-01", 0, "00:00", "03:00"))
      .toEqual([
        window(
          "2026-11-01T05:00:00Z",
          "2026-11-01T09:00:00Z"
        ),
      ]);
  });

  it("closes ambiguous fall transition boundaries", () => {
    expect(day("America/Chicago", "2026-11-01", 0, "01:30", "03:00"))
      .toEqual([]);
  });

  it("supports empty working schedules", () => {
    expect(parseWeeklyIntervals([])).toEqual([]);
  });

  it("rejects invalid time zones", () => {
    expect(() => day("Invalid/Zone", "2026-12-01", 2))
      .toThrow();
  });

  it("rejects invalid weekdays", () => {
    expect(() => parseWeeklyIntervals([
      { weekday: 7, start: "09:00", end: "17:00" },
    ])).toThrow();
  });

  it("rejects invalid clock values", () => {
    expect(() => parseWeeklyIntervals([
      { weekday: 2, start: "25:00", end: "17:00" },
    ])).toThrow();
  });

  it("rejects reversed and overnight intervals", () => {
    expect(() => parseWeeklyIntervals([
      { weekday: 2, start: "22:00", end: "06:00" },
    ])).toThrow();
  });

  it("rejects zero-length intervals", () => {
    expect(() => parseWeeklyIntervals([
      { weekday: 2, start: "09:00", end: "09:00" },
    ])).toThrow();
  });

  it("preserves separate working intervals around breaks", () => {
    const result = buildScheduleWindows(
      "UTC",
      [
        { weekday: 2, start: "09:00", end: "12:00" },
        { weekday: 2, start: "13:00", end: "17:00" },
      ],
      utc("2026-12-01T00:00:00Z"),
      utc("2026-12-02T00:00:00Z")
    );

    expect(result).toEqual([
      window("2026-12-01T09:00:00Z", "2026-12-01T12:00:00Z"),
      window("2026-12-01T13:00:00Z", "2026-12-01T17:00:00Z"),
    ]);
  });

  it("rejects an excessive query range", () => {
    expect(() => buildScheduleWindows(
      "UTC", [], 0, 400 * 86_400_000
    )).toThrow();
  });

  it("rejects an invalid range", () => {
    expect(() => buildScheduleWindows(
      "UTC", [], 1000, 1000
    )).toThrow();
  });
});
