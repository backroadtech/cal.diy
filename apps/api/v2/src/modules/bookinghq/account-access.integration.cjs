/*
 * BookingHQ synthetic development database integration tests.
 * Execute through Node stdin from /workspace/packages/prisma.
 * Never execute against a production database.
 */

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
  AccountAccessService,
  AccountAccessError
} = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/account-access.service.ts"
);

const {
  PrismaAccountAccessRepository
} = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/account-access.repository.ts"
);

const connection = new URL(process.env.DATABASE_URL);

assert.equal(connection.hostname, "bookinghq-postgres");
assert.equal(connection.pathname, "/bookinghq_dev");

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
    error => error instanceof AccountAccessError &&
      error.status === status
  );
}

async function snapshot(db) {
  return db.$queryRaw`
    SELECT
      n.id,
      n."userId",
      n."teamId",
      n.role::text AS role,
      n.accepted,
      m.active,
      u.locked,
      u.role::text AS "systemRole"
    FROM "Membership" n
    JOIN "BookingHQMembership" m
      ON m."userId" = n."userId"
      AND m."teamId" = n."teamId"
    JOIN users u ON u.id = n."userId"
    ORDER BY n.id
  `;
}

async function main() {
  await prisma.$connect();

  const before = await snapshot(prisma);

  assert.equal(before.length, 3);

  assert.deepEqual(
    before.map(x => [
      x.userId, x.teamId, x.role,
      x.accepted, x.active, x.locked, x.systemRole
    ]),
    [
      [1, 1, "OWNER", true, true, false, "USER"],
      [2, 1, "MEMBER", true, true, false, "USER"],
      [3, 2, "OWNER", true, true, false, "USER"]
    ]
  );

  const rollback = new Error("EXPECTED_TEST_ROLLBACK");

  try {
    await prisma.$transaction(async tx => {
      const repository = new PrismaAccountAccessRepository(tx);
      const service = new AccountAccessService(repository);

      await test("Owner membership", async () => {
        const m = await service.requireMembership(1, 1);
        assert.equal(m.role, "OWNER");
      });

      await test("Representative membership", async () => {
        const m = await service.requireMembership(2, 1);
        assert.equal(m.role, "MEMBER");
      });

      await test("Solo owner membership", async () => {
        const m = await service.requireMembership(3, 2);
        assert.equal(m.role, "OWNER");
      });

      await test("Owner distribution permissions", async () => {
        await service.requirePermission(1, 1, "manage_distribution");
      });

      await test("Representative own appointment permissions", async () => {
        await service.requirePermission(2, 1, "view_own_bookings");
      });

      await test("Representative distribution denied", async () => {
        await reject(
          () => service.requirePermission(2, 1, "manage_distribution"),
          403
        );
      });

      await test("Representative reassignment denied", async () => {
        await reject(
          () => service.requirePermission(2, 1, "reassign_booking"),
          403
        );
      });

      await test("Representative team access denied", async () => {
        await reject(
          () => service.requirePermission(2, 1, "view_team"),
          403
        );
      });

      await test("External owner denied Business A", async () => {
        await reject(() => service.requireMembership(3, 1), 404);
      });

      await test("Business A owner denied Business B", async () => {
        await reject(() => service.requireMembership(1, 2), 404);
      });

      await test("Invalid caller identity denied", async () => {
        await reject(() => service.requireMembership(0, 1), 401);
      });

      await test("Unknown business denied", async () => {
        await reject(
          () => service.requireMembership(1, 999999),
          404
        );
      });

      await test("Owner account list isolated", async () => {
        const list = await service.listAccessibleAccounts(1);
        assert.deepEqual(list.map(x => x.teamId), [1]);
      });

      await test("External account list isolated", async () => {
        const list = await service.listAccessibleAccounts(3);
        assert.deepEqual(list.map(x => x.teamId), [2]);
      });

      await test("Inactive membership denied", async () => {
        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET active = false
          WHERE "userId" = 2 AND "teamId" = 1
        `;

        await reject(() => service.requireMembership(2, 1), 404);

        assert.deepEqual(
          await service.listAccessibleAccounts(2), []
        );

        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET active = true
          WHERE "userId" = 2 AND "teamId" = 1
        `;
      });

      await test("Unaccepted membership denied", async () => {
        await tx.$executeRaw`
          UPDATE "Membership"
          SET accepted = false
          WHERE "userId" = 2 AND "teamId" = 1
        `;

        await reject(() => service.requireMembership(2, 1), 404);

        await tx.$executeRaw`
          UPDATE "Membership"
          SET accepted = true
          WHERE "userId" = 2 AND "teamId" = 1
        `;
      });

      await test("Locked user denied", async () => {
        await tx.$executeRaw`
          UPDATE users SET locked = true WHERE id = 2
        `;

        await reject(() => service.requireMembership(2, 1), 404);

        assert.deepEqual(
          await service.listAccessibleAccounts(2), []
        );

        await tx.$executeRaw`
          UPDATE users SET locked = false WHERE id = 2
        `;
      });

      await test("Role changes immediately enforced", async () => {
        await tx.$executeRaw`
          UPDATE "Membership" SET role = 'ADMIN'
          WHERE "userId" = 2 AND "teamId" = 1
        `;

        const m = await service.requirePermission(
          2, 1, "manage_distribution"
        );

        assert.equal(m.role, "ADMIN");

        await tx.$executeRaw`
          UPDATE "Membership" SET role = 'MEMBER'
          WHERE "userId" = 2 AND "teamId" = 1
        `;

        await reject(
          () => service.requirePermission(2, 1, "manage_distribution"),
          403
        );
      });

      await test("System admin cannot bypass membership", async () => {
        await tx.$executeRaw`
          UPDATE users SET role = 'ADMIN' WHERE id = 3
        `;

        await reject(
          () => service.requirePermission(3, 1, "manage_account"),
          404
        );

        await tx.$executeRaw`
          UPDATE users SET role = 'USER' WHERE id = 3
        `;
      });

      await test("Unknown user has no accessible accounts", async () => {
        assert.deepEqual(
          await service.listAccessibleAccounts(999999), []
        );
      });

      await test("Representative cannot view notifications", async () => {
        await reject(
          () => service.requirePermission(2, 1, "view_notifications"),
          403
        );
      });

      await test("Representative cannot view audit", async () => {
        await reject(
          () => service.requirePermission(2, 1, "view_audit"),
          403
        );
      });

      await test("Invalid business identifiers rejected", async () => {
        await reject(() => service.requireMembership(1, -1), 404);
        await reject(() => service.requireMembership(1, 1.5), 404);
      });

      await test("Invalid caller identifiers rejected", async () => {
        await reject(() => service.requireMembership(-1, 1), 401);
        await reject(() => service.requireMembership(1.5, 1), 401);
      });

      await test("Shared representative retains separate account roles", async () => {
        await tx.$executeRaw`
          INSERT INTO "Membership"
            ("userId", "teamId", role, accepted)
          VALUES (2, 2, 'ADMIN', true)
        `;

        await tx.$executeRaw`
          INSERT INTO "BookingHQMembership"
            ("userId", "teamId", active, "updatedAt")
          VALUES (2, 2, true, CURRENT_TIMESTAMP)
        `;

        const accounts = await service.listAccessibleAccounts(2);

        assert.deepEqual(
          accounts.map(x => [x.teamId, x.role]),
          [[1, "MEMBER"], [2, "ADMIN"]]
        );

        await reject(
          () => service.requirePermission(2, 1, "manage_account"),
          403
        );

        await service.requirePermission(2, 2, "manage_account");
      });

      throw rollback;
    }, {
      timeout: 30000
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }

  assert.equal(passed, 25);

  const after = await snapshot(prisma);
  assert.deepEqual(after, before);

  console.log("PASS: membership snapshot unchanged after rollback");
  console.log(`PERSISTENT REPOSITORY: ${passed}/25 PASSED`);
}

main()
  .catch(error => {
    console.error("Integration verification failed:", error.name);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
