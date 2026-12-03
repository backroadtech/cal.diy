import { describe, expect, it } from "vitest";
import {
  parseStaffAvailabilityQuery,
} from "./staff-availability.service";

const valid = {
  startDate: "2026-12-03",
  endDate: "2026-12-09",
  timeZone: "America/Chicago",
  expectedVersion: "1",
};

describe("BookingHQ staff availability query validation", () => {
  it("accepts a valid availability query", () => {
    expect(parseStaffAvailabilityQuery(valid)).toEqual({
      ...valid,
      expectedVersion: 1,
    });
  });

  it.each([
    "America/Chicago",
    "America/New_York",
    "America/Los_Angeles",
    "Asia/Manila",
    "UTC",
  ])("accepts time zone %s", timeZone => {
    expect(parseStaffAvailabilityQuery({
      ...valid, timeZone,
    }).timeZone).toBe(timeZone);
  });

  it("accepts the highest mutable version", () => {
    expect(parseStaffAvailabilityQuery({
      ...valid,
      expectedVersion: "2147483646",
    }).expectedVersion).toBe(2147483646);
  });

  it.each([
    "0",
    "-1",
    "01",
    "1.5",
    "1e2",
    "2147483647",
    "2147483648",
    "",
  ])("rejects invalid version %s", expectedVersion => {
    expect(() => parseStaffAvailabilityQuery({
      ...valid, expectedVersion,
    })).toThrow();
  });

  it.each([
    "12/03/2026",
    "2026-12-3",
    "2026-12-03T00:00:00Z",
    "",
  ])("rejects malformed start date %s", startDate => {
    expect(() => parseStaffAvailabilityQuery({
      ...valid, startDate,
    })).toThrow();
  });

  it.each([
    "Invalid/Zone",
    "",
    "x".repeat(101),
  ])("rejects invalid time zone %s", timeZone => {
    expect(() => parseStaffAvailabilityQuery({
      ...valid, timeZone,
    })).toThrow();
  });

  it.each([
    "startDate",
    "endDate",
    "timeZone",
    "expectedVersion",
  ])("rejects missing parameter %s", key => {
    const query: Record<string, unknown> = { ...valid };
    delete query[key];

    expect(() => parseStaffAvailabilityQuery(query))
      .toThrow();
  });

  it.each([
    { hostUserId: "2" },
    { teamId: "2" },
    { includeNotes: "true" },
    { includeCredentials: "true" },
  ])("rejects unsupported parameters %#", extra => {
    expect(() => parseStaffAvailabilityQuery({
      ...valid, ...extra,
    })).toThrow();
  });

  it.each([
    { startDate: ["2026-12-03", "2026-12-04"] },
    { endDate: ["2026-12-09", "2026-12-10"] },
    { timeZone: ["UTC", "America/Chicago"] },
    { expectedVersion: ["1", "2"] },
    { expectedVersion: 1 },
    { endDate: null },
  ])("rejects ambiguous parameter types %#", extra => {
    expect(() => parseStaffAvailabilityQuery({
      ...valid, ...extra,
    })).toThrow();
  });
});
