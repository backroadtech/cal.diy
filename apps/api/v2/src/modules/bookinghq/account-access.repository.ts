import type {
  AccountAccessRepository,
  MembershipRecord,
} from "./account-access.service";

export interface AccountQueryClient {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
}

export class PrismaAccountAccessRepository
  implements AccountAccessRepository {

  constructor(
    private readonly db: AccountQueryClient
  ) {}

  async findMembership(
    userId: number,
    teamId: number
  ): Promise<MembershipRecord | null> {
    const rows = await this.db.$queryRaw<MembershipRecord[]>`
      SELECT
        n.id,
        n."userId",
        n."teamId",
        n.role::text AS role,
        n.accepted,
        m.active,
        u.locked
      FROM "Membership" n
      JOIN "BookingHQMembership" m
        ON m."userId" = n."userId"
        AND m."teamId" = n."teamId"
      JOIN "BookingHQAccount" a
        ON a."teamId" = n."teamId"
      JOIN users u
        ON u.id = n."userId"
      WHERE n."userId" = ${userId}
        AND n."teamId" = ${teamId}
    `;

    return rows[0] ?? null;
  }

  async findMemberships(
    userId: number
  ): Promise<MembershipRecord[]> {
    return this.db.$queryRaw<MembershipRecord[]>`
      SELECT
        n.id,
        n."userId",
        n."teamId",
        n.role::text AS role,
        n.accepted,
        m.active,
        u.locked
      FROM "Membership" n
      JOIN "BookingHQMembership" m
        ON m."userId" = n."userId"
        AND m."teamId" = n."teamId"
      JOIN "BookingHQAccount" a
        ON a."teamId" = n."teamId"
      JOIN users u
        ON u.id = n."userId"
      WHERE n."userId" = ${userId}
      ORDER BY n."teamId"
    `;
  }
}
