import {
  canPerform,
  isActiveMember,
  type AccountAction,
  type AccountMembership,
  type AccountRole,
} from "./account-policy";

export interface MembershipRecord {
  id: number;
  userId: number;
  teamId: number;
  role: string;
  accepted: boolean;
  active: boolean;
  locked: boolean;
}

export interface AccountAccessRepository {
  findMembership(
    userId: number,
    teamId: number
  ): Promise<MembershipRecord | null>;

  findMemberships(
    userId: number
  ): Promise<MembershipRecord[]>;
}

export class AccountAccessError extends Error {
  constructor(
    public readonly status: 401 | 403 | 404,
    message: string
  ) {
    super(message);
    this.name = "AccountAccessError";
  }
}

function validId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isAccountRole(value: string): value is AccountRole {
  return value === "OWNER" ||
    value === "ADMIN" ||
    value === "MEMBER";
}

export class AccountAccessService {
  constructor(
    private readonly repository: AccountAccessRepository
  ) {}

  private normalize(
    record: MembershipRecord | null,
    userId: number,
    teamId: number
  ): AccountMembership | null {
    if (!record ||
        record.userId !== userId ||
        record.teamId !== teamId ||
        record.locked !== false ||
        !isAccountRole(record.role)) {
      return null;
    }

    const membership: AccountMembership = {
      id: record.id,
      userId: record.userId,
      teamId: record.teamId,
      role: record.role,
      accepted: record.accepted,
      active: record.active,
    };

    return isActiveMember(membership, teamId)
      ? membership
      : null;
  }

  async requireMembership(
    authenticatedUserId: number,
    teamId: number
  ): Promise<AccountMembership> {
    if (!validId(authenticatedUserId)) {
      throw new AccountAccessError(401, "Authentication required");
    }

    if (!validId(teamId)) {
      throw new AccountAccessError(404, "Account not found");
    }

    const record = await this.repository.findMembership(
      authenticatedUserId,
      teamId
    );

    const membership = this.normalize(
      record,
      authenticatedUserId,
      teamId
    );

    if (!membership) {
      throw new AccountAccessError(404, "Account not found");
    }

    return membership;
  }

  async requirePermission(
    authenticatedUserId: number,
    teamId: number,
    action: AccountAction
  ): Promise<AccountMembership> {
    const membership = await this.requireMembership(
      authenticatedUserId,
      teamId
    );

    if (!canPerform(membership, teamId, action)) {
      throw new AccountAccessError(403, "Permission denied");
    }

    return membership;
  }

  async listAccessibleAccounts(
    authenticatedUserId: number
  ): Promise<AccountMembership[]> {
    if (!validId(authenticatedUserId)) {
      throw new AccountAccessError(401, "Authentication required");
    }

    const records = await this.repository.findMemberships(
      authenticatedUserId
    );

    const result: AccountMembership[] = [];

    for (const record of records) {
      if (!validId(record.teamId)) continue;

      const membership = this.normalize(
        record,
        authenticatedUserId,
        record.teamId
      );

      if (membership) result.push(membership);
    }

    return result.sort((a, b) => a.teamId - b.teamId);
  }
}
