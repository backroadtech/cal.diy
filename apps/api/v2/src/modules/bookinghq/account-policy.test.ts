import { describe, expect, it } from "vitest";

import {
  canChangeMemberAccess,
  canEditSchedule,
  canInvite,
  canManageMember,
  canPerform,
  canViewBooking,
  isActiveMember,
  type AccountAction,
  type AccountMembership,
} from "./account-policy";

const owner: AccountMembership = {
  id: 1,
  teamId: 1,
  userId: 1,
  role: "OWNER",
  accepted: true,
  active: true,
};

const representative: AccountMembership = {
  ...owner,
  id: 2,
  userId: 2,
  role: "MEMBER",
};

const externalOwner: AccountMembership = {
  ...owner,
  id: 3,
  userId: 3,
  teamId: 2,
};

const admin: AccountMembership = {
  ...owner,
  id: 4,
  userId: 4,
  role: "ADMIN",
};

describe("BookingHQ account authorization policy", () => {
  it("recognizes active accepted memberships", () => {
    expect(isActiveMember(owner, 1)).toBe(true);
  });

  it("rejects absent membership", () => {
    expect(canPerform(null, 1, "view_account")).toBe(false);
  });

  it("rejects cross-business membership", () => {
    expect(canPerform(externalOwner, 1, "view_team")).toBe(false);
  });

  it("rejects inactive membership", () => {
    expect(canPerform(
      { ...owner, active: false }, 1, "manage_account"
    )).toBe(false);
  });

  it("rejects unaccepted invitations", () => {
    expect(canPerform(
      { ...owner, accepted: false }, 1, "view_account"
    )).toBe(false);
  });

  it("rejects unknown actions", () => {
    expect(canPerform(
      owner, 1, "unknown_action" as AccountAction
    )).toBe(false);
  });

  it("allows owners to manage distribution", () => {
    expect(canPerform(owner, 1, "manage_distribution")).toBe(true);
  });

  it("allows admins to reassign appointments", () => {
    expect(canPerform(admin, 1, "reassign_booking")).toBe(true);
  });

  it("denies representative access to team management", () => {
    expect(canPerform(
      representative, 1, "view_team"
    )).toBe(false);
  });

  it("denies representative distribution management", () => {
    expect(canPerform(
      representative, 1, "manage_distribution"
    )).toBe(false);
  });

  it("denies representative reassignment", () => {
    expect(canPerform(
      representative, 1, "reassign_booking"
    )).toBe(false);
  });

  it("denies representative audit access", () => {
    expect(canPerform(
      representative, 1, "view_audit"
    )).toBe(false);
  });

  it("denies representative notification access", () => {
    expect(canPerform(
      representative, 1, "view_notifications"
    )).toBe(false);
  });

  it("allows admins to manage representatives", () => {
    expect(canManageMember(admin, representative)).toBe(true);
  });

  it("prevents admins from managing owners", () => {
    expect(canManageMember(admin, owner)).toBe(false);
  });

  it("prevents admins from managing other admins", () => {
    expect(canManageMember(admin, {
      ...admin, id: 5, userId: 5
    })).toBe(false);
  });

  it("prevents admin self-elevation", () => {
    expect(canChangeMemberAccess(
      admin, admin, "OWNER", true, [owner, admin]
    )).toBe(false);
  });

  it("prevents admins from promoting representatives", () => {
    expect(canChangeMemberAccess(
      admin, representative, "ADMIN", true,
      [owner, admin, representative]
    )).toBe(false);
  });

  it("allows owners to promote representatives", () => {
    expect(canChangeMemberAccess(
      owner, representative, "ADMIN", true,
      [owner, representative]
    )).toBe(true);
  });

  it("allows admins to invite representatives only", () => {
    expect(canInvite(admin, 1, "MEMBER")).toBe(true);
    expect(canInvite(admin, 1, "ADMIN")).toBe(false);
    expect(canInvite(admin, 1, "OWNER")).toBe(false);
  });

  it("prevents cross-business invitations", () => {
    expect(canInvite(owner, 2, "MEMBER")).toBe(false);
  });

  it("protects the last active owner from demotion", () => {
    expect(canChangeMemberAccess(
      owner, owner, "ADMIN", true, [owner, representative]
    )).toBe(false);
  });

  it("protects the last active owner from deactivation", () => {
    expect(canChangeMemberAccess(
      owner, owner, "OWNER", false, [owner]
    )).toBe(false);
  });

  it("does not count another business owner as a replacement", () => {
    expect(canChangeMemberAccess(
      owner, owner, "MEMBER", true, [owner, externalOwner]
    )).toBe(false);
  });

  it("does not count inactive replacement owners", () => {
    expect(canChangeMemberAccess(
      owner, owner, "MEMBER", true,
      [owner, { ...owner, id: 5, userId: 5, active: false }]
    )).toBe(false);
  });

  it("allows demotion when another active owner remains", () => {
    expect(canChangeMemberAccess(
      owner, owner, "MEMBER", true,
      [owner, { ...owner, id: 5, userId: 5 }]
    )).toBe(true);
  });

  it("allows representatives to view their own bookings", () => {
    expect(canViewBooking(representative, 1, 2)).toBe(true);
  });

  it("denies representatives access to other hosts bookings", () => {
    expect(canViewBooking(representative, 1, 1)).toBe(false);
  });

  it("denies cross-business booking access even for owners", () => {
    expect(canViewBooking(owner, 2, 1)).toBe(false);
  });

  it("allows admins to see business appointments", () => {
    expect(canViewBooking(admin, 1, 2)).toBe(true);
  });

  it("allows representatives to edit their own schedules", () => {
    expect(canEditSchedule(
      representative, representative
    )).toBe(true);
  });

  it("denies representatives editing other schedules", () => {
    expect(canEditSchedule(representative, owner)).toBe(false);
  });

  it("allows admins to edit representative schedules", () => {
    expect(canEditSchedule(admin, representative)).toBe(true);
  });

  it("prevents admins from editing owner schedules", () => {
    expect(canEditSchedule(admin, owner)).toBe(false);
  });

  it("prevents same-person cross-business schedule access", () => {
    expect(canEditSchedule(
      owner, { ...owner, id: 8, teamId: 2 }
    )).toBe(false);
  });
});
