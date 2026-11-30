export type AccountRole = "OWNER" | "ADMIN" | "MEMBER";

export interface AccountMembership {
  id: number;
  teamId: number;
  userId: number;
  role: AccountRole;
  accepted: boolean;
  active: boolean;
}

export type AccountAction =
  | "view_account"
  | "view_team"
  | "manage_account"
  | "manage_distribution"
  | "view_all_bookings"
  | "view_own_bookings"
  | "reassign_booking"
  | "view_audit"
  | "edit_own_schedule"
  | "view_notifications";

const ROLES = new Set<string>(["OWNER", "ADMIN", "MEMBER"]);

const ALL_MEMBER_ACTIONS = new Set<AccountAction>([
  "view_account",
  "view_own_bookings",
  "edit_own_schedule",
]);

const MANAGER_ACTIONS = new Set<AccountAction>([
  "view_team",
  "manage_account",
  "manage_distribution",
  "view_all_bookings",
  "reassign_booking",
  "view_audit",
  "view_notifications",
]);

export function isActiveMember(
  membership: AccountMembership | null | undefined,
  teamId: number
): membership is AccountMembership {
  return Boolean(
    membership &&
    membership.teamId === teamId &&
    membership.accepted === true &&
    membership.active === true &&
    ROLES.has(membership.role)
  );
}

export function canPerform(
  actor: AccountMembership | null | undefined,
  teamId: number,
  action: AccountAction
): boolean {
  if (!isActiveMember(actor, teamId)) return false;

  if (ALL_MEMBER_ACTIONS.has(action)) return true;

  return (
    MANAGER_ACTIONS.has(action) &&
    (actor.role === "OWNER" || actor.role === "ADMIN")
  );
}

export function canManageMember(
  actor: AccountMembership,
  target: AccountMembership
): boolean {
  if (!isActiveMember(actor, target.teamId)) return false;
  if (!ROLES.has(target.role)) return false;

  if (actor.role === "OWNER") return true;

  return (
    actor.role === "ADMIN" &&
    target.role === "MEMBER" &&
    actor.userId !== target.userId
  );
}

export function canInvite(
  actor: AccountMembership,
  teamId: number,
  requestedRole: AccountRole
): boolean {
  if (!isActiveMember(actor, teamId)) return false;
  if (!ROLES.has(requestedRole)) return false;

  if (actor.role === "OWNER") return true;

  return actor.role === "ADMIN" && requestedRole === "MEMBER";
}

export function canViewBooking(
  actor: AccountMembership | null | undefined,
  bookingTeamId: number,
  assignedUserId: number
): boolean {
  if (!isActiveMember(actor, bookingTeamId)) return false;

  return (
    canPerform(actor, bookingTeamId, "view_all_bookings") ||
    actor.userId === assignedUserId
  );
}

export function canEditSchedule(
  actor: AccountMembership,
  target: AccountMembership
): boolean {
  if (!isActiveMember(actor, target.teamId)) return false;
  if (!isActiveMember(target, target.teamId)) return false;

  return (
    actor.userId === target.userId ||
    canManageMember(actor, target)
  );
}

export function canChangeMemberAccess(
  actor: AccountMembership,
  target: AccountMembership,
  nextRole: AccountRole,
  nextActive: boolean,
  memberships: readonly AccountMembership[]
): boolean {
  if (!canManageMember(actor, target)) return false;
  if (!ROLES.has(nextRole)) return false;
  if (typeof nextActive !== "boolean") return false;
  if (!target.accepted) return false;

  if (actor.role !== "OWNER" && nextRole !== "MEMBER") {
    return false;
  }

  const removesActiveOwner =
    target.role === "OWNER" &&
    isActiveMember(target, target.teamId) &&
    (nextRole !== "OWNER" || !nextActive);

  if (removesActiveOwner) {
    return memberships.some(
      (member) =>
        member.id !== target.id &&
        member.userId !== target.userId &&
        member.role === "OWNER" &&
        isActiveMember(member, target.teamId)
    );
  }

  return true;
}
