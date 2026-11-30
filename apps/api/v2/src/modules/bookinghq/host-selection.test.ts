import { describe, expect, it } from "vitest";

import {
  selectHost,
  type CandidateHost,
  type SelectionInput,
} from "./host-selection";

const minute = 60_000;
const hour = 60 * minute;

const now = Date.parse("2026-12-01T14:00:00Z");
const start = now + 2 * hour;

function host(
  userId: number,
  overrides: Partial<CandidateHost> = {}
): CandidateHost {
  return {
    userId,
    teamId: 1,
    active: true,
    accepted: true,
    locked: false,
    excluded: false,
    availableWindows: [{
      start: now,
      end: now + 8 * hour,
    }],
    minimumNoticeMinutes: 60,
    bookingWindowDays: 60,
    ...overrides,
  };
}

function fixture(
  overrides: Partial<SelectionInput> = {}
): SelectionInput {
  return {
    teamId: 1,
    accountMode: "TEAM",
    mode: "PRIORITY_CASCADE",
    accountHostId: 1,
    priorityUserIds: [2, 3, 1],
    now,
    start,
    durationMinutes: 30,
    beforeBufferMinutes: 0,
    afterBufferMinutes: 0,
    minimumNoticeMinutes: 60,
    bookingWindowDays: 60,
    candidates: [host(1), host(2), host(3)],
    occupancy: [],
    timeOff: [],
    ...overrides,
  };
}

function busy(userId: number) {
  return {
    userId,
    start,
    end: start + 30 * minute,
  };
}

describe("BookingHQ host selection", () => {
  it("selects the first configured representative", () => {
    expect(selectHost(fixture()).hostUserId).toBe(2);
  });

  it("respects administrator priority changes", () => {
    expect(selectHost(fixture({
      priorityUserIds: [3, 2, 1],
    })).hostUserId).toBe(3);
  });

  it("falls back when the first host is occupied", () => {
    expect(selectHost(fixture({
      occupancy: [busy(2)],
    })).hostUserId).toBe(3);
  });

  it("falls back to the third priority", () => {
    expect(selectHost(fixture({
      occupancy: [busy(2), busy(3)],
    })).hostUserId).toBe(1);
  });

  it("returns no host when everyone is occupied", () => {
    expect(selectHost(fixture({
      occupancy: [busy(1), busy(2), busy(3)],
    })).hostUserId).toBeNull();
  });

  it("never selects someone outside the configured list", () => {
    expect(selectHost(fixture({
      priorityUserIds: [2],
      occupancy: [busy(2)],
    })).hostUserId).toBeNull();
  });

  it("skips inactive representatives", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { active: false }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("skips unaccepted memberships", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { accepted: false }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("skips locked representatives", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { locked: true }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("skips temporarily excluded representatives", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { excluded: true }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("rejects membership from another business", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { teamId: 2 }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("honors business-specific working hours", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { availableWindows: [] }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("requires the entire appointment to fit working hours", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, {
          availableWindows: [{
            start,
            end: start + 15 * minute,
          }],
        }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("honors personal time off across businesses", () => {
    expect(selectHost(fixture({
      timeOff: [{
        ...busy(2),
        teamId: 2,
        scope: "PERSONAL",
      }],
    })).hostUserId).toBe(3);
  });

  it("ignores business time off belonging to another business", () => {
    expect(selectHost(fixture({
      timeOff: [{
        ...busy(2),
        teamId: 2,
        scope: "BUSINESS",
      }],
    })).hostUserId).toBe(2);
  });

  it("honors time off for the selected business", () => {
    expect(selectHost(fixture({
      timeOff: [{
        ...busy(2),
        teamId: 1,
        scope: "BUSINESS",
      }],
    })).hostUserId).toBe(3);
  });

  it("honors event minimum notice", () => {
    expect(selectHost(fixture({
      minimumNoticeMinutes: 180,
    })).hostUserId).toBeNull();
  });

  it("honors individual minimum notice", () => {
    expect(selectHost(fixture({
      candidates: [
        host(2, { minimumNoticeMinutes: 180 }),
        host(3),
      ],
    })).hostUserId).toBe(3);
  });

  it("honors maximum booking window", () => {
    expect(selectHost(fixture({
      start: now + 2 * 86_400_000,
      bookingWindowDays: 1,
    })).hostUserId).toBeNull();
  });

  it("honors buffers before the appointment", () => {
    expect(selectHost(fixture({
      beforeBufferMinutes: 15,
      occupancy: [{
        userId: 2,
        start: start - 30 * minute,
        end: start,
      }],
    })).hostUserId).toBe(3);
  });

  it("honors buffers after the appointment", () => {
    expect(selectHost(fixture({
      afterBufferMinutes: 15,
      occupancy: [{
        userId: 2,
        start: start + 30 * minute,
        end: start + hour,
      }],
    })).hostUserId).toBe(3);
  });

  it("allows adjacent appointments without buffers", () => {
    expect(selectHost(fixture({
      occupancy: [{
        userId: 2,
        start: start - 30 * minute,
        end: start,
      }],
    })).hostUserId).toBe(2);
  });

  it("does not fall back in fixed-host mode", () => {
    expect(selectHost(fixture({
      mode: "FIXED_HOST",
      priorityUserIds: [2],
      occupancy: [busy(2)],
    })).hostUserId).toBeNull();
  });

  it("assigns solo appointments only to the account host", () => {
    expect(selectHost(fixture({
      accountMode: "SOLO",
      mode: "SOLO",
      priorityUserIds: [],
    })).hostUserId).toBe(1);
  });

  it("does not fall back in solo mode", () => {
    expect(selectHost(fixture({
      accountMode: "SOLO",
      mode: "SOLO",
      priorityUserIds: [],
      occupancy: [busy(1)],
    })).hostUserId).toBeNull();
  });

  it("produces deterministic internal selection evidence", () => {
    const input = fixture({ occupancy: [busy(2)] });

    expect(selectHost(input)).toEqual({
      hostUserId: 3,
      evaluated: [
        { userId: 2, blocker: "OCCUPIED" },
        { userId: 3, blocker: null },
      ],
    });

    expect(selectHost(input)).toEqual(selectHost(input));
  });

  it("rejects duplicate configured priorities", () => {
    expect(() => selectHost(fixture({
      priorityUserIds: [2, 2],
    }))).toThrow();
  });

  it("rejects duplicate membership identities", () => {
    expect(() => selectHost(fixture({
      candidates: [host(2), host(2)],
    }))).toThrow();
  });

  it("rejects malformed occupancy intervals", () => {
    expect(() => selectHost(fixture({
      occupancy: [{
        userId: 2,
        start,
        end: start - minute,
      }],
    }))).toThrow();
  });

  it("rejects incompatible account modes", () => {
    expect(() => selectHost(fixture({
      accountMode: "SOLO",
    }))).toThrow();
  });

  it("rejects invalid appointment timestamps", () => {
    expect(() => selectHost(fixture({
      start: Number.NaN,
    }))).toThrow();
  });

  it("rejects negative appointment buffers", () => {
    expect(() => selectHost(fixture({
      beforeBufferMinutes: -1,
    }))).toThrow();
  });
});
