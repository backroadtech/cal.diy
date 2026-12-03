import { describe, expect, it } from "vitest";
import {
  parseAppointmentFilters,
} from "./appointment-reading.service";

const cursor = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const validCursor = {
  order: "recent",
  time: 1796143261164,
  uid: "12345678-1234-4234-8234-123456789abc",
};

describe("BookingHQ operational appointment filters", () => {
  it("defaults to recent activity rather than appointment date", () => {
    expect(parseAppointmentFilters({})).toEqual({
      limit: 50,
      order: "recent",
      status: "all",
      staffId: null,
      q: "",
      cursor: null,
    });
  });

  it.each(["recent", "upcoming", "oldest"])(
    "accepts order %s",
    order => {
      expect(parseAppointmentFilters({ order }).order)
        .toBe(order);
    }
  );

  it.each(["all", "accepted", "cancelled"])(
    "accepts status %s",
    status => {
      expect(parseAppointmentFilters({ status }).status)
        .toBe(status);
    }
  );

  it("accepts the maximum page size", () => {
    expect(parseAppointmentFilters({ limit: "100" }).limit)
      .toBe(100);
  });

  it("accepts the smallest page size", () => {
    expect(parseAppointmentFilters({ limit: "1" }).limit)
      .toBe(1);
  });

  it("accepts an assigned representative filter", () => {
    expect(parseAppointmentFilters({ staffId: "2" }).staffId)
      .toBe(2);
  });

  it("preserves literal search characters", () => {
    expect(parseAppointmentFilters({ q: " A%_B " }).q)
      .toBe("A%_B");
  });

  it("accepts an exact compound cursor", () => {
    expect(parseAppointmentFilters({
      cursor: cursor(validCursor),
    }).cursor).toEqual(validCursor);
  });

  it("accepts an upcoming appointment cursor", () => {
    const value = { ...validCursor, order: "upcoming" };

    expect(parseAppointmentFilters({
      order: "upcoming",
      cursor: cursor(value),
    }).cursor).toEqual(value);
  });

  it.each([
    "0", "101", "-1", "1.5", "01", "1e2", "",
    "999999999999999999",
  ])("rejects invalid page size %s", limit => {
    expect(() => parseAppointmentFilters({ limit }))
      .toThrow();
  });

  it.each([
    { order: "unknown" },
    { order: ["recent", "oldest"] },
    { status: "confirmed" },
    { status: ["accepted", "cancelled"] },
    { staffId: "0" },
    { staffId: "-1" },
    { staffId: "2147483648" },
    { staffId: ["1", "2"] },
    { limit: 10 },
    { limit: ["10", "20"] },
    { q: "x".repeat(101) },
    { q: "invalid\u0000text" },
    { q: ["first", "second"] },
    { cursor: "!" },
    { cursor: "a".repeat(513) },
    { cursor: cursor({}) },
    { cursor: cursor({
      ...validCursor, order: "oldest"
    }) },
    { cursor: cursor({
      ...validCursor, time: 1.5
    }) },
    { cursor: cursor({
      ...validCursor, time: "1796143261164"
    }) },
    { cursor: cursor({
      ...validCursor, uid: "../invalid"
    }) },
    { cursor: cursor({
      ...validCursor, extra: true
    }) },
    { teamId: "2" },
    { includeNotes: "true" },
    { includeCredentials: "true" },
  ])("rejects malformed or unsupported query %#", query => {
    expect(() => parseAppointmentFilters(query))
      .toThrow();
  });
});
