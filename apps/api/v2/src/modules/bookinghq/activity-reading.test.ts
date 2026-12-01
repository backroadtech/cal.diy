import { describe, expect, it } from "vitest";
import { parseActivityFilters } from "./activity-reading.service";

const validTime = "2026-12-01T16:41:01.164Z";
const validId = "12345678-1234-4234-8234-123456789abc";

function cursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value))
    .toString("base64url");
}

describe("BookingHQ activity filters", () => {
  it("uses bounded newest-first defaults", () => {
    const result = parseActivityFilters({});

    expect(result.limit).toBe(50);
    expect(result.order).toBe("desc");
    expect(result.types).toHaveLength(4);
    expect(result.cursor).toBeNull();
    expect(result.staffId).toBeNull();
  });

  it("accepts the maximum page size", () => {
    expect(parseActivityFilters({ limit: "100" }).limit)
      .toBe(100);
  });

  it("accepts ascending order", () => {
    expect(parseActivityFilters({ order: "asc" }).order)
      .toBe("asc");
  });

  it("accepts multiple known activity types", () => {
    expect(parseActivityFilters({
      types: "booked,reassigned",
    }).types).toEqual(["booked", "reassigned"]);
  });

  it("accepts a valid representative filter", () => {
    expect(parseActivityFilters({ staffId: "2" }).staffId)
      .toBe(2);
  });

  it("trims literal search terms", () => {
    expect(parseActivityFilters({ q: "  A%_B  " }).q)
      .toBe("A%_B");
  });

  it("accepts a canonical UTC date range", () => {
    const result = parseActivityFilters({
      from: validTime,
      to: "2026-12-02T00:00:00.000Z",
    });

    expect(result.from?.toISOString()).toBe(validTime);
  });

  it("accepts a valid compound cursor", () => {
    expect(parseActivityFilters({
      cursor: cursor({
        occurredAt: validTime,
        id: validId,
      }),
    }).cursor).toEqual({
      occurredAt: validTime,
      id: validId,
    });
  });

  it.each([
    "0", "101", "-1", "1.5", "1e2", "01", "", "999999999999999999",
  ])("rejects invalid page size %s", limit => {
    expect(() => parseActivityFilters({ limit })).toThrow();
  });

  it.each([
    { limit: 10 },
    { limit: ["10", "20"] },
    { order: "random" },
    { types: "unknown" },
    { types: "booked,booked" },
    { types: "" },
    { types: "booked," },
    { staffId: "0" },
    { staffId: "2147483648" },
    { staffId: ["1", "2"] },
    { q: "x".repeat(101) },
    { q: "test\u0000value" },
    { q: ["one", "two"] },
    { from: "2026-02-30T00:00:00.000Z" },
    { from: "2026-12-01" },
    { from: "2026-12-01T00:00:00+01:00" },
    { from: validTime, to: validTime },
    { from: validTime, to: "2026-11-30T00:00:00.000Z" },
    { cursor: "!" },
    { cursor: "a".repeat(513) },
    { cursor: cursor({}) },
    { cursor: cursor({ occurredAt: validTime, id: "invalid" }) },
    { cursor: cursor({ occurredAt: "invalid", id: validId }) },
    { cursor: cursor({ occurredAt: validTime, id: validId, extra: true }) },
    { teamId: "2" },
    { includeSecrets: "true" },
  ])("rejects malformed or unsupported query %#", query => {
    expect(() => parseActivityFilters(query)).toThrow();
  });
});
