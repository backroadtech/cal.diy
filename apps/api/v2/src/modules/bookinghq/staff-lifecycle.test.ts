import { describe, expect, it } from "vitest";

import {
  normalizeStaffReason,
  validateStaffMutation,
  validateStaffRescheduling,
} from "./staff-lifecycle.service";

const now = Date.parse("2026-12-02T12:00:00Z");

const valid = {
  expectedVersion: 1,
  idempotencyKey: "synthetic-request-867h",
};

describe("BookingHQ staff lifecycle validation", () => {
  it("accepts a valid cancellation request", () => {
    expect(() => validateStaffMutation(valid, now))
      .not.toThrow();
  });

  it("accepts a valid rescheduling request", () => {
    expect(() => validateStaffRescheduling({
      ...valid,
      start: now + 3600000,
    }, now)).not.toThrow();
  });

  it.each([
    0, -1, 1.5, NaN, Infinity,
    2147483647, 2147483648,
  ])("rejects invalid version %s", expectedVersion => {
    expect(() => validateStaffMutation({
      ...valid, expectedVersion,
    }, now)).toThrow();
  });

  it.each([
    "",
    "short",
    "x".repeat(129),
    "invalid key with spaces",
    "invalid/key",
    "invalid.key.867h",
  ])("rejects invalid request key %s", idempotencyKey => {
    expect(() => validateStaffMutation({
      ...valid, idempotencyKey,
    }, now)).toThrow();
  });

  it.each([
    NaN, Infinity, 1.5, 8.64e15 + 1,
  ])("rejects invalid clock value %s", time => {
    expect(() => validateStaffMutation(valid, time))
      .toThrow();
  });

  it.each([
    NaN, Infinity, 1.5, 8.64e15 + 1,
  ])("rejects invalid reschedule timestamp %s", start => {
    expect(() => validateStaffRescheduling({
      ...valid, start,
    }, now)).toThrow();
  });

  it("allows an absent reason", () => {
    expect(normalizeStaffReason(undefined)).toBeNull();
  });

  it("normalizes empty reasons", () => {
    expect(normalizeStaffReason("   ")).toBeNull();
  });

  it("trims a private reason", () => {
    expect(normalizeStaffReason("  Schedule change  "))
      .toBe("Schedule change");
  });

  it("accepts Unicode reasons", () => {
    expect(normalizeStaffReason("Cambio de horario"))
      .toBe("Cambio de horario");
  });

  it("accepts valid supplementary Unicode", () => {
    expect(normalizeStaffReason("\uD83D\uDE00"))
      .toBe("\uD83D\uDE00");
  });

  it("accepts a 500-character reason", () => {
    expect(normalizeStaffReason("x".repeat(500)))
      .toHaveLength(500);
  });

  it.each([
    null,
    123,
    true,
    {},
    [],
    "x".repeat(501),
    "invalid\u0000reason",
    "\uD800",
    "\uDC00",
  ])("rejects invalid reason %#", reason => {
    expect(() => normalizeStaffReason(reason))
      .toThrow();
  });
});
