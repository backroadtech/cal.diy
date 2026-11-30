require("ts-node").register({
  transpileOnly: true,
  skipProject: true,
  compilerOptions: {
    module: "CommonJS",
    moduleResolution: "Node",
    target: "ES2022",
    esModuleInterop: true
  }
});

const assert = require("node:assert/strict");

const { PrismaClient } = require(
  "/workspace/packages/prisma/generated/prisma/client.ts"
);

const { PrismaPg } = require("@prisma/adapter-pg");

const {
  updateDistributionInTransaction: update
} = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/distribution-mutation.service.ts"
);

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname, "bookinghq-postgres");
assert.equal(url.pathname, "/bookinghq_dev");

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: process.env.DATABASE_URL
  })
});

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log("PASS:", name);
}

async function reject(operation, status) {
  await assert.rejects(
    operation,
    error => error.status === status
  );
}

function input(overrides = {}) {
  return {
    mode: "PRIORITY_CASCADE",
    userIds: [2, 1],
    expectedVersion: 1,
    idempotencyKey: "bookinghq-test-update-001",
    ...overrides
  };
}

async function snapshot(db) {
  const policy = await db.$queryRaw`
    SELECT "eventTypeId", "teamId", mode::text, version
    FROM "BookingHQEventPolicy"
    ORDER BY "eventTypeId"
  `;

  const priorities = await db.$queryRaw`
    SELECT "eventTypeId", "teamId", "userId", rank
    FROM "BookingHQPriority"
    ORDER BY "eventTypeId", rank
  `;

  const counts = await db.$queryRaw`
    SELECT
      (SELECT COUNT(*)::int
       FROM "BookingHQAdminAudit") AS audit,
      (SELECT COUNT(*)::int
       FROM "BookingHQIdempotency") AS idempotency
  `;

  return { policy, priorities, counts: counts[0] };
}

async function main() {
  await prisma.$connect();

  const before = await snapshot(prisma);

  assert.deepEqual(before.counts, {
    audit: 0,
    idempotency: 0
  });

  assert.deepEqual(
    before.policy.map(x => [x.eventTypeId, x.version]),
    [[4, 1], [5, 1]]
  );

  assert.deepEqual(
    before.priorities.map(x => [x.eventTypeId, x.userId, x.rank]),
    [[4, 1, 1], [4, 2, 2]]
  );

  const rollback = new Error("EXPECTED_TEST_ROLLBACK");

  try {
    await prisma.$transaction(async tx => {

      await test("Representative cannot change distribution", async () => {
        await reject(() => update(tx, 2, 1, 4, input()), 403);
      });

      await test("External owner cannot change Business A", async () => {
        await reject(() => update(tx, 3, 1, 4, input()), 404);
      });

      await test("Cross-business appointment type rejected", async () => {
        await reject(() => update(tx, 1, 1, 5, input()), 404);
      });

      await test("Cross-business representative rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({ userIds: [3] })),
          400
        );
      });

      await test("Duplicate representatives rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({ userIds: [1, 1] })),
          400
        );
      });

      await test("Empty priority cascade rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({ userIds: [] })),
          400
        );
      });

      await test("Fixed host requires exactly one representative", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({ mode: "FIXED_HOST" })),
          400
        );
      });

      await test("Incompatible solo mode rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({
            mode: "SOLO",
            userIds: []
          })),
          400
        );
      });

      await test("Invalid idempotency key rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({
            idempotencyKey: "short"
          })),
          400
        );
      });

      await test("Stale configuration version rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({
            expectedVersion: 9
          })),
          409
        );
      });

      await test("Inactive representative rejected", async () => {
        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET active = false
          WHERE "teamId" = 1 AND "userId" = 2
        `;

        await reject(() => update(tx, 1, 1, 4, input()), 400);

        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET active = true
          WHERE "teamId" = 1 AND "userId" = 2
        `;
      });

      await test("Rejected operations leave configuration unchanged", async () => {
        assert.deepEqual(await snapshot(tx), before);
      });

      let result;

      await test("Owner successfully reverses representative priority", async () => {
        result = await update(tx, 1, 1, 4, input());

        assert.equal(result.version, 2);
        assert.deepEqual(result.userIds, [2, 1]);
      });

      await test("New priority order persisted", async () => {
        const rows = await tx.$queryRaw`
          SELECT "userId", rank
          FROM "BookingHQPriority"
          WHERE "eventTypeId" = 4
          ORDER BY rank
        `;

        assert.deepEqual(rows, [
          { userId: 2, rank: 1 },
          { userId: 1, rank: 2 }
        ]);
      });

      await test("Identical retry returns original result", async () => {
        assert.deepEqual(
          await update(tx, 1, 1, 4, input()),
          result
        );
      });

      await test("Retry does not duplicate audit or idempotency records", async () => {
        const current = await snapshot(tx);

        assert.deepEqual(current.counts, {
          audit: 1,
          idempotency: 1
        });

        assert.equal(current.policy[0].version, 2);
      });

      await test("Changed request with same key rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({
            userIds: [1, 2]
          })),
          409
        );
      });

      await test("Stale version with new request key rejected", async () => {
        await reject(
          () => update(tx, 1, 1, 4, input({
            idempotencyKey: "bookinghq-stale-version-002"
          })),
          409
        );
      });

      await test("Audit accurately records before and after states", async () => {
        const rows = await tx.$queryRaw`
          SELECT "actorUserId", "teamId",
                 "beforeState", "afterState"
          FROM "BookingHQAdminAudit"
        `;

        assert.equal(rows.length, 1);
        assert.equal(rows[0].actorUserId, 1);
        assert.equal(rows[0].teamId, 1);
        assert.equal(rows[0].beforeState.version, 1);
        assert.deepEqual(rows[0].beforeState.userIds, [1, 2]);
        assert.deepEqual(rows[0].afterState, result);
      });

      await test("Revoked authorization prevents cached replay", async () => {
        await tx.$executeRaw`
          UPDATE "Membership"
          SET role = 'MEMBER'
          WHERE "teamId" = 1 AND "userId" = 1
        `;

        await reject(() => update(tx, 1, 1, 4, input()), 403);

        await tx.$executeRaw`
          UPDATE "Membership"
          SET role = 'OWNER'
          WHERE "teamId" = 1 AND "userId" = 1
        `;
      });

      await test("Owner can switch to fixed host", async () => {
        const fixed = await update(tx, 1, 1, 4, input({
          mode: "FIXED_HOST",
          userIds: [2],
          expectedVersion: 2,
          idempotencyKey: "bookinghq-fixed-host-003"
        }));

        assert.equal(fixed.version, 3);
        assert.equal(fixed.mode, "FIXED_HOST");
        assert.deepEqual(fixed.userIds, [2]);
      });

      await test("Solo owner configuration succeeds independently", async () => {
        const solo = await update(tx, 3, 2, 5, input({
          mode: "SOLO",
          userIds: [],
          expectedVersion: 1,
          idempotencyKey: "bookinghq-solo-update-004"
        }));

        assert.equal(solo.teamId, 2);
        assert.equal(solo.version, 2);
        assert.deepEqual(solo.userIds, []);
      });

      await test("Expired idempotency record cannot be reused", async () => {
        await tx.$executeRaw`
          UPDATE "BookingHQIdempotency"
          SET "createdAt" = CURRENT_TIMESTAMP - INTERVAL '2 days',
              "expiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 day'
          WHERE "teamId" = 1
        `;

        await reject(() => update(tx, 1, 1, 4, input()), 409);
      });

      throw rollback;

    }, {
      isolationLevel: "ReadCommitted",
      timeout: 30000
    });

  } catch (error) {
    if (error !== rollback) throw error;
  }

  assert.equal(passed, 23);

  const after = await snapshot(prisma);
  assert.deepEqual(after, before);

  console.log("PASS: all temporary policy and audit changes rolled back");
  console.log(`DISTRIBUTION MUTATIONS: ${passed}/23 PASSED`);
}

main()
  .catch(error => {
    console.error(
      "Distribution verification failed:",
      error.name,
      error.message
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
