import type {
  DistributionMode,
} from "./distribution-mutation.service";

export interface TimeInterval {
  start: number;
  end: number;
}

export interface CandidateHost {
  userId: number;
  teamId: number;
  active: boolean;
  accepted: boolean;
  locked: boolean;
  excluded: boolean;
  availableWindows: TimeInterval[];
  minimumNoticeMinutes: number;
  bookingWindowDays: number;
}

export interface HostOccupancy extends TimeInterval {
  userId: number;
}

export interface HostTimeOff extends TimeInterval {
  userId: number;
  teamId: number;
  scope: "PERSONAL" | "BUSINESS";
}

export interface SelectionInput {
  teamId: number;
  accountMode: "SOLO" | "TEAM";
  mode: DistributionMode;
  accountHostId: number;
  priorityUserIds: number[];

  now: number;
  start: number;
  durationMinutes: number;
  beforeBufferMinutes: number;
  afterBufferMinutes: number;
  minimumNoticeMinutes: number;
  bookingWindowDays: number;

  candidates: CandidateHost[];

  // Existing appointments must already include
  // their own applicable buffers.
  occupancy: HostOccupancy[];

  timeOff: HostTimeOff[];
}

export type Blocker =
  | "MEMBERSHIP"
  | "INACTIVE"
  | "EXCLUDED"
  | "NOTICE"
  | "BOOKING_WINDOW"
  | "WORKING_HOURS"
  | "TIME_OFF"
  | "OCCUPIED";

export interface HostSelectionResult {
  hostUserId: number | null;
  evaluated: {
    userId: number;
    blocker: Blocker | null;
  }[];
}

const MINUTE = 60_000;
const DAY = 86_400_000;

function validId(value: number): boolean {
  return Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) &&
    Math.abs(value) <= 8.64e15;
}

function validInteger(
  value: number,
  minimum: number,
  maximum: number
): boolean {
  return Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum;
}

function validInterval(interval: TimeInterval): boolean {
  return !!interval &&
    validTimestamp(interval.start) &&
    validTimestamp(interval.end) &&
    interval.end > interval.start;
}

function overlaps(
  first: TimeInterval,
  second: TimeInterval
): boolean {
  return first.start < second.end &&
    second.start < first.end;
}

function invalid(): never {
  throw new Error("Invalid host selection input");
}

function validate(input: SelectionInput): void {
  if (!input || typeof input !== "object") invalid();

  if (
    !validId(input.teamId) ||
    !validId(input.accountHostId) ||
    !validTimestamp(input.now) ||
    !validTimestamp(input.start) ||
    !validInteger(input.durationMinutes, 1, 1440) ||
    !validInteger(input.beforeBufferMinutes, 0, 1440) ||
    !validInteger(input.afterBufferMinutes, 0, 1440) ||
    !validInteger(input.minimumNoticeMinutes, 0, 525600) ||
    !validInteger(input.bookingWindowDays, 1, 366)
  ) invalid();

  if (!["SOLO", "TEAM"].includes(input.accountMode)) {
    invalid();
  }

  if (!["SOLO", "FIXED_HOST", "PRIORITY_CASCADE"].includes(input.mode)) {
    invalid();
  }

  if (
    (input.accountMode === "SOLO") !==
    (input.mode === "SOLO")
  ) invalid();

  if (
    !Array.isArray(input.priorityUserIds) ||
    input.priorityUserIds.length > 100 ||
    !input.priorityUserIds.every(validId) ||
    new Set(input.priorityUserIds).size !==
      input.priorityUserIds.length
  ) invalid();

  if (
    (input.mode === "SOLO" &&
      input.priorityUserIds.length !== 0) ||
    (input.mode === "FIXED_HOST" &&
      input.priorityUserIds.length !== 1) ||
    (input.mode === "PRIORITY_CASCADE" &&
      input.priorityUserIds.length < 1)
  ) invalid();

  if (
    !Array.isArray(input.candidates) ||
    !Array.isArray(input.occupancy) ||
    !Array.isArray(input.timeOff)
  ) invalid();

  const identities = new Set<string>();

  for (const candidate of input.candidates) {
    if (
      !candidate ||
      !validId(candidate.userId) ||
      !validId(candidate.teamId) ||
      ![
        candidate.active,
        candidate.accepted,
        candidate.locked,
        candidate.excluded,
      ].every(value => typeof value === "boolean") ||
      !Array.isArray(candidate.availableWindows) ||
      !candidate.availableWindows.every(validInterval) ||
      !validInteger(candidate.minimumNoticeMinutes, 0, 525600) ||
      !validInteger(candidate.bookingWindowDays, 1, 366)
    ) invalid();

    const identity =
      `${candidate.teamId}:${candidate.userId}`;

    if (identities.has(identity)) invalid();

    identities.add(identity);
  }

  for (const item of input.occupancy) {
    if (!validInterval(item) || !validId(item.userId)) {
      invalid();
    }
  }

  for (const item of input.timeOff) {
    if (
      !validInterval(item) ||
      !validId(item.userId) ||
      !validId(item.teamId) ||
      !["PERSONAL", "BUSINESS"].includes(item.scope)
    ) invalid();
  }
}

export function selectHost(
  input: SelectionInput
): HostSelectionResult {
  validate(input);

  const appointment: TimeInterval = {
    start: input.start,
    end: input.start + input.durationMinutes * MINUTE,
  };

  const buffered: TimeInterval = {
    start: appointment.start -
      input.beforeBufferMinutes * MINUTE,
    end: appointment.end +
      input.afterBufferMinutes * MINUTE,
  };

  if (
    !validInterval(appointment) ||
    !validInterval(buffered)
  ) invalid();

  const order = input.mode === "SOLO"
    ? [input.accountHostId]
    : [...input.priorityUserIds];

  const result: HostSelectionResult = {
    hostUserId: null,
    evaluated: [],
  };

  for (const userId of order) {
    const candidate = input.candidates.find(host =>
      host.userId === userId &&
      host.teamId === input.teamId
    );

    let blocker: Blocker | null = null;

    if (!candidate) {
      blocker = "MEMBERSHIP";
    } else if (
      !candidate.active ||
      !candidate.accepted ||
      candidate.locked
    ) {
      blocker = "INACTIVE";
    } else if (candidate.excluded) {
      blocker = "EXCLUDED";
    } else if (
      appointment.start < input.now +
        Math.max(
          input.minimumNoticeMinutes,
          candidate.minimumNoticeMinutes
        ) * MINUTE
    ) {
      blocker = "NOTICE";
    } else if (
      appointment.end > input.now +
        Math.min(
          input.bookingWindowDays,
          candidate.bookingWindowDays
        ) * DAY
    ) {
      blocker = "BOOKING_WINDOW";
    } else if (
      !candidate.availableWindows.some(window =>
        window.start <= appointment.start &&
        window.end >= appointment.end
      )
    ) {
      blocker = "WORKING_HOURS";
    } else if (
      input.timeOff.some(item =>
        item.userId === userId &&
        (
          item.scope === "PERSONAL" ||
          item.teamId === input.teamId
        ) &&
        overlaps(item, buffered)
      )
    ) {
      blocker = "TIME_OFF";
    } else if (
      input.occupancy.some(item =>
        item.userId === userId &&
        overlaps(item, buffered)
      )
    ) {
      // Occupancy is global to the person,
      // regardless of which business owns the booking.
      blocker = "OCCUPIED";
    }

    result.evaluated.push({ userId, blocker });

    if (blocker === null) {
      result.hostUserId = userId;
      return result;
    }
  }

  return result;
}
