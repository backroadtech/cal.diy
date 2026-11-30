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

url.pathname = "/bookinghq_concurrency_853d2c";

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: url.toString()
  })
});

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log("PASS:", name);
}

function input(overrides = {}) {
  return {
    mode: "PRIORITY_CASCADE",
    userIds: [2, 1],
    expectedVersion: 1,
    idempotencyKey: "bookinghq-concurrent-001",
    ...overrides
  };
}

function transaction(operation) {
  return prisma.$transaction(operation, {
    isolationLevel: "ReadCommitted",
    maxWait: 10000,
    timeout: 30000
  });
}

function change(payload, actor = 1) {
  return transaction(tx =>
    update(tx, actor, 1, 4, payload)
  );
}

async function snapshot() {
  const policies = await prisma.$queryRaw`
    SELECT "eventTypeId", mode::text, version
    FROM "BookingHQEventPolicy"
    ORDER BY "eventTypeId"
  `;

  const priorities = await prisma.$queryRaw`
    SELECT "eventTypeId", "userId", rank
    FROM "BookingHQPriority"
    ORDER BY "eventTypeId", rank
  `;

  const counts = await prisma.$queryRaw`
    SELECT
      (SELECT COUNT(*)::int
       FROM "BookingHQAdminAudit") AS audit,
      (SELECT COUNT(*)::int
       FROM "BookingHQIdempotency") AS idempotency
  `;

  return {
    policies,
    priorities,
    counts: counts[0]
  };
}

async function main() {
  await prisma.$connect();

  const database = await prisma.$queryRaw`
    SELECT current_database()::text AS name
  `;

  assert.equal(
    database[0].name,
    "bookinghq_concurrency_853d2c"
  );

  const initial = await snapshot();

  assert.deepEqual(initial.counts, {
    audit: 0,
    idempotency: 0
  });

  assert.equal(initial.policies[0].version, 1);

  // Establish a second authorized administrator
  // exclusively in the disposable database.

  await prisma.$executeRaw`
    UPDATE "Membership"
    SET role = 'ADMIN'
    WHERE "teamId" = 1 AND "userId" = 2
  `;

  await test("Competing administrators cannot overwrite the same version", async () => {
    const results = await Promise.allSettled([
      change(input({
        idempotencyKey: "bookinghq-competing-owner-001"
      }), 1),

      change(input({
        userIds: [1, 2],
        idempotencyKey: "bookinghq-competing-admin-002"
      }), 2)
    ]);

    const success = results.filter(
      x => x.status === "fulfilled"
    );

    const failure = results.filter(
      x => x.status === "rejected"
    );

    assert.equal(success.length, 1);
    assert.equal(failure.length, 1);
    assert.equal(failure[0].reason.status, 409);
    assert.equal(success[0].value.version, 2);
  });

  await test("Competing updates produce exactly one audit record", async () => {
    const state = await snapshot();

    assert.equal(state.policies[0].version, 2);

    assert.deepEqual(state.counts, {
      audit: 1,
      idempotency: 1
    });
  });

  const retryPayload = input({
    expectedVersion: 2,
    idempotencyKey: "bookinghq-identical-retry-003"
  });

  await test("Simultaneous identical retries return the same result", async () => {
    const results = await Promise.all([
      change(retryPayload),
      change(retryPayload),
      change(retryPayload)
    ]);

    assert.equal(results[0].version, 3);
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
  });

  await test("Concurrent retries create only one mutation", async () => {
    const state = await snapshot();

    assert.equal(state.policies[0].version, 3);

    assert.deepEqual(state.counts, {
      audit: 2,
      idempotency: 2
    });
  });

  await test("Concurrent conflicting payloads with the same key are rejected", async () => {
    const key = "bookinghq-conflicting-key-004";

    const results = await Promise.allSettled([
      change(input({
        expectedVersion: 3,
        idempotencyKey: key,
        userIds: [1, 2]
      })),

      change(input({
        expectedVersion: 3,
        idempotencyKey: key,
        userIds: [2, 1]
      }))
    ]);

    const success = results.filter(
      x => x.status === "fulfilled"
    );

    const failure = results.filter(
      x => x.status === "rejected"
    );

    assert.equal(success.length, 1);
    assert.equal(failure.length, 1);
    assert.equal(failure[0].reason.status, 409);
  });

  await test("Conflicting retries leave one committed version increment", async () => {
    const state = await snapshot();

    assert.equal(state.policies[0].version, 4);

    assert.deepEqual(state.counts, {
      audit: 3,
      idempotency: 3
    });
  });

  const rollbackBaseline = await snapshot();

  const failurePayload = input({
    expectedVersion: 4,
    mode: "FIXED_HOST",
    userIds: [2],
    idempotencyKey: "bookinghq-forced-failure-005"
  });

  await test("Forced failure rolls back configuration and audit writes", async () => {
    const forced = new Error("EXPECTED_FORCED_FAILURE");

    await assert.rejects(
      () => transaction(async tx => {
        const result = await update(
          tx, 1, 1, 4, failurePayload
        );

        assert.equal(result.version, 5);

        throw forced;
      }),
      error => error === forced
    );

    assert.deepEqual(
      await snapshot(),
      rollbackBaseline
    );
  });

  await test("Failed transaction can be retried safely", async () => {
    const result = await change(failurePayload);

    assert.equal(result.version, 5);
    assert.equal(result.mode, "FIXED_HOST");
    assert.deepEqual(result.userIds, [2]);
  });

  await test("Separate businesses update independently", async () => {
    const results = await Promise.all([
      change(input({
        expectedVersion: 5,
        idempotencyKey: "bookinghq-parallel-team-006"
      })),

      transaction(tx => update(
        tx, 3, 2, 5,
        input({
          mode: "SOLO",
          userIds: [],
          expectedVersion: 1,
          idempotencyKey: "bookinghq-parallel-solo-007"
        })
      ))
    ]);

    assert.equal(results[0].version, 6);
    assert.equal(results[1].version, 2);

    assert.equal(results[0].teamId, 1);
    assert.equal(results[1].teamId, 2);
  });

  await test("Final audit and idempotency counts reconcile", async () => {
    const state = await snapshot();

    assert.deepEqual(
      state.policies.map(x => [
        x.eventTypeId, x.version
      ]),
      [[4, 6], [5, 2]]
    );

    assert.deepEqual(state.counts, {
      audit: 6,
      idempotency: 6
    });

    assert.deepEqual(
      state.priorities.map(x => [
        x.eventTypeId, x.userId, x.rank
      ]),
      [[4, 2, 1], [4, 1, 2]]
    );

    const audit = await prisma.$queryRaw`
      SELECT
        "teamId",
        "actorUserId",
        "beforeState",
        "afterState"
      FROM "BookingHQAdminAudit"
    `;

    for (const record of audit) {
      assert.equal(
        record.afterState.version,
        record.beforeState.version + 1
      );

      assert.equal(
        record.afterState.teamId,
        record.teamId
      );
    }

    const versions = audit
      .filter(x => x.teamId === 1)
      .map(x => x.afterState.version)
      .sort((a, b) => a - b);

    assert.deepEqual(versions, [2, 3, 4, 5, 6]);
  });

  assert.equal(passed, 10);

  console.log(`CONCURRENCY TESTS: ${passed}/10 PASSED`);
}

main()
  .catch(error => {
    console.error(
      "Concurrency verification failed:",
      error.name,
      error.message
    );

    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
