import { createHash, randomUUID } from "node:crypto";

import {
  AccountAccessService,
} from "./account-access.service";

import {
  PrismaAccountAccessRepository,
  type AccountQueryClient,
} from "./account-access.repository";

export type DistributionMode =
  | "SOLO"
  | "FIXED_HOST"
  | "PRIORITY_CASCADE";

export interface DistributionUpdate {
  mode: DistributionMode;
  userIds: number[];
  expectedVersion: number;
  idempotencyKey: string;
}

export interface DistributionState {
  eventTypeId: number;
  teamId: number;
  mode: DistributionMode;
  version: number;
  userIds: number[];
}

export interface MutationTransaction extends AccountQueryClient {
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
}

export class DistributionMutationError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "DistributionMutationError";
  }
}

function validId(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;
}

function hash(value: string): string {
  return createHash("sha256")
    .update(value, "utf8")
    .digest("hex");
}

function validate(input: DistributionUpdate): void {
  if (!input || typeof input !== "object") {
    throw new DistributionMutationError(400, "Invalid input");
  }

  if (!["SOLO", "FIXED_HOST", "PRIORITY_CASCADE"].includes(input.mode)) {
    throw new DistributionMutationError(400, "Invalid distribution mode");
  }

  if (!validId(input.expectedVersion) ||
      input.expectedVersion >= 2147483647) {
    throw new DistributionMutationError(400, "Invalid version");
  }

  if (
    typeof input.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.idempotencyKey)
  ) {
    throw new DistributionMutationError(400, "Invalid idempotency key");
  }

  if (
    !Array.isArray(input.userIds) ||
    input.userIds.length > 100 ||
    !input.userIds.every(validId) ||
    new Set(input.userIds).size !== input.userIds.length
  ) {
    throw new DistributionMutationError(400, "Invalid representative list");
  }

  if (
    (input.mode === "SOLO" && input.userIds.length !== 0) ||
    (input.mode === "FIXED_HOST" && input.userIds.length !== 1) ||
    (input.mode === "PRIORITY_CASCADE" && input.userIds.length < 1)
  ) {
    throw new DistributionMutationError(400, "Invalid distribution configuration");
  }
}

/*
 * Must be called inside a database transaction.
 * All BookingHQ administrative writers must acquire the
 * same account row lock before modifying account state.
 */
export async function updateDistributionInTransaction(
  tx: MutationTransaction,
  authenticatedUserId: number,
  teamId: number,
  eventTypeId: number,
  input: DistributionUpdate
): Promise<DistributionState> {
  validate(input);

  if (!validId(teamId) || !validId(eventTypeId)) {
    throw new DistributionMutationError(404, "Resource not found");
  }

  const accounts = await tx.$queryRaw<
    { mode: string; hostUserId: number }[]
  >`
    SELECT mode::text AS mode, "hostUserId"
    FROM "BookingHQAccount"
    WHERE "teamId" = ${teamId}
    FOR UPDATE
  `;

  if (accounts.length !== 1) {
    throw new DistributionMutationError(404, "Resource not found");
  }

  const access = new AccountAccessService(
    new PrismaAccountAccessRepository(tx)
  );

  // Lock the actor's authorization records for this mutation.
  await tx.$queryRaw`
    SELECT n.id
    FROM "Membership" n
    JOIN "BookingHQMembership" m
      ON m."teamId" = n."teamId"
      AND m."userId" = n."userId"
    JOIN users u ON u.id = n."userId"
    WHERE n."teamId" = ${teamId}
      AND n."userId" = ${authenticatedUserId}
    FOR UPDATE OF n, m, u
  `;

  await access.requirePermission(
    authenticatedUserId,
    teamId,
    "manage_distribution"
  );

  const operation = "UPDATE_DISTRIBUTION";

  const keyHash = hash(input.idempotencyKey);

  const requestHash = hash(JSON.stringify({
    eventTypeId,
    mode: input.mode,
    userIds: input.userIds,
    expectedVersion: input.expectedVersion,
  }));

  // Authorize before returning any cached result.
  const previous = await tx.$queryRaw<
    {
      requestHash: string;
      response: DistributionState;
      expired: boolean;
    }[]
  >`
    SELECT
      "requestHash",
      response,
      ("expiresAt" <= CURRENT_TIMESTAMP) AS expired
    FROM "BookingHQIdempotency"
    WHERE "teamId" = ${teamId}
      AND "actorUserId" = ${authenticatedUserId}
      AND operation = ${operation}
      AND "keyHash" = ${keyHash}
  `;

  if (previous.length > 0) {
    if (previous[0].expired ||
        previous[0].requestHash !== requestHash) {
      throw new DistributionMutationError(
        409,
        "Idempotency key cannot be reused"
      );
    }

    return previous[0].response;
  }

  const account = accounts[0];

  if (
    (account.mode === "SOLO" && input.mode !== "SOLO") ||
    (account.mode === "TEAM" && input.mode === "SOLO")
  ) {
    throw new DistributionMutationError(
      400,
      "Distribution mode incompatible with account"
    );
  }

  const policies = await tx.$queryRaw<
    { mode: DistributionMode; version: number }[]
  >`
    SELECT mode::text AS mode, version
    FROM "BookingHQEventPolicy"
    WHERE "eventTypeId" = ${eventTypeId}
      AND "teamId" = ${teamId}
    FOR UPDATE
  `;

  if (policies.length !== 1) {
    throw new DistributionMutationError(404, "Resource not found");
  }

  const policy = policies[0];

  if (policy.version !== input.expectedVersion) {
    throw new DistributionMutationError(
      409,
      "Configuration version conflict"
    );
  }

  const candidates = input.mode === "SOLO"
    ? [account.hostUserId]
    : input.userIds;

  // Acquire representative locks in stable order.
  for (const userId of [...candidates].sort((a, b) => a - b)) {
    const rows = await tx.$queryRaw<{ userId: number }[]>`
      SELECT m."userId"
      FROM "BookingHQMembership" m
      JOIN "Membership" n
        ON n."teamId" = m."teamId"
        AND n."userId" = m."userId"
      JOIN users u ON u.id = m."userId"
      WHERE m."teamId" = ${teamId}
        AND m."userId" = ${userId}
        AND m.active = true
        AND n.accepted = true
        AND u.locked = false
      FOR UPDATE OF m, n, u
    `;

    if (rows.length !== 1) {
      throw new DistributionMutationError(
        400,
        "Representative is not eligible for this business"
      );
    }
  }

  const oldPriorities = await tx.$queryRaw<
    { userId: number }[]
  >`
    SELECT "userId"
    FROM "BookingHQPriority"
    WHERE "eventTypeId" = ${eventTypeId}
      AND "teamId" = ${teamId}
    ORDER BY rank
  `;

  const before: DistributionState = {
    eventTypeId,
    teamId,
    mode: policy.mode,
    version: policy.version,
    userIds: oldPriorities.map(row => row.userId),
  };

  const after: DistributionState = {
    eventTypeId,
    teamId,
    mode: input.mode,
    version: policy.version + 1,
    userIds: [...input.userIds],
  };

  const changed = await tx.$executeRaw`
    UPDATE "BookingHQEventPolicy"
    SET mode = ${input.mode}::"BookingHQDistributionMode",
        version = version + 1,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "eventTypeId" = ${eventTypeId}
      AND "teamId" = ${teamId}
      AND version = ${input.expectedVersion}
  `;

  if (changed !== 1) {
    throw new DistributionMutationError(
      409,
      "Configuration version conflict"
    );
  }

  await tx.$executeRaw`
    DELETE FROM "BookingHQPriority"
    WHERE "eventTypeId" = ${eventTypeId}
      AND "teamId" = ${teamId}
  `;

  for (let i = 0; i < after.userIds.length; i++) {
    await tx.$executeRaw`
      INSERT INTO "BookingHQPriority"
        ("eventTypeId", "teamId", "userId", rank)
      VALUES
        (${eventTypeId}, ${teamId}, ${after.userIds[i]}, ${i + 1})
    `;
  }

  await tx.$executeRaw`
    INSERT INTO "BookingHQAdminAudit"
      (
        id, "teamId", "actorUserId",
        action, "resourceType", "resourceId",
        "requestId", "beforeState", "afterState"
      )
    VALUES
      (
        ${randomUUID()}, ${teamId}, ${authenticatedUserId},
        ${operation}, 'EVENT_TYPE', ${String(eventTypeId)},
        ${randomUUID()},
        ${JSON.stringify(before)}::jsonb,
        ${JSON.stringify(after)}::jsonb
      )
  `;

  await tx.$executeRaw`
    INSERT INTO "BookingHQIdempotency"
      (
        "teamId", "actorUserId", operation,
        "keyHash", "requestHash", response,
        "statusCode", "expiresAt"
      )
    VALUES
      (
        ${teamId}, ${authenticatedUserId}, ${operation},
        ${keyHash}, ${requestHash},
        ${JSON.stringify(after)}::jsonb,
        200, CURRENT_TIMESTAMP + INTERVAL '24 hours'
      )
  `;

  return after;
}
