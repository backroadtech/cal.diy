import {
  getStaffAvailability,
  parseStaffAvailabilityQuery,
} from "./staff-availability.service";
import { Post, Query, HttpCode } from "@nestjs/common";
import {
  cancelStaffBooking,
  rescheduleStaffBooking,
  StaffLifecycleError,
} from "./staff-lifecycle.service";
import {
  parseAppointmentFilters,
  readAppointments,
} from "./appointment-reading.service";
import {
  parseActivityFilters,
  readBookingActivity,
  readBookingDetail,
} from "./activity-reading.service";

import {
  BookingCreationError,
  createBookingInTransaction,
} from "./booking-creation.service";

import {
  ReassignmentError,
  reassignBookingInTransaction,
} from "./booking-reassignment.service";

import {
  AvailabilityError,
  evaluateAvailability,
} from "./availability.repository";
import {
  BadRequestException,
  Body,
  Put,
} from "@nestjs/common";

import {
  DistributionMutationError,
  updateDistributionInTransaction,
  type DistributionUpdate,
} from "./distribution-mutation.service";

import {
  Controller,
  Get,
  Header,
  HttpException,
  NotFoundException,
  Param,
  Req,
  UnauthorizedException,
  UseGuards,
  VERSION_NEUTRAL,
} from "@nestjs/common";

import { PrismaWriteService } from "@/modules/prisma/prisma-write.service";

import {
  AccountAccessError,
  AccountAccessService,
} from "./account-access.service";

import {
  PrismaAccountAccessRepository,
} from "./account-access.repository";

import {
  BookingHQAuthGuard,
  type BookingHQRequest,
} from "./bookinghq-auth.guard";

@Controller({
  path: "api/bookinghq/v1",
  version: VERSION_NEUTRAL,
})
@UseGuards(BookingHQAuthGuard)
export class BookingHQController {
  constructor(private readonly database: PrismaWriteService) {}

  private identity(request: BookingHQRequest): number {
    const id = request.bookingHQUserId;

    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      throw new UnauthorizedException("Authentication required");
    }

    return id;
  }

  private businessId(value: string): number {
    if (!/^[1-9][0-9]*$/.test(value)) {
      throw new NotFoundException("Account not found");
    }

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id > 2147483647) {
      throw new NotFoundException("Account not found");
    }

    return id;
  }

  private async protect<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof AccountAccessError ||
        error instanceof DistributionMutationError ||
        error instanceof BookingCreationError ||
        error instanceof ReassignmentError ||
        error instanceof StaffLifecycleError ||
        error instanceof AvailabilityError
      ) {
        throw new HttpException(error.message, error.status);
      }

      throw error;
    }
  }

  @Get("me/businesses")
  @Header("Cache-Control", "no-store")
  async businesses(@Req() request: BookingHQRequest) {
    const userId = this.identity(request);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const memberships =
          await access.listAccessibleAccounts(userId);

        const businesses = [];

        for (const member of memberships) {
          const rows = await tx.$queryRaw<
            {
              id: number;
              name: string;
              slug: string | null;
              mode: string;
              version: number;
            }[]
          >`
            SELECT
              t.id, t.name, t.slug,
              a.mode::text AS mode,
              a.version
            FROM "Team" t
            JOIN "BookingHQAccount" a
              ON a."teamId" = t.id
            WHERE t.id = ${member.teamId}
          `;

          if (rows.length === 1) {
            businesses.push({
              ...rows[0],
              role: member.role,
            });
          }
        }

        return { status: "success", data: businesses };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Get("businesses/:id/access")
  @Header("Cache-Control", "no-store")
  async accountAccess(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const member = await access.requireMembership(
          userId, teamId
        );

        const manager =
          member.role === "OWNER" || member.role === "ADMIN";

        return {
          status: "success",
          data: {
            businessId: teamId,
            userId: member.userId,
            membershipId: member.id,
            role: member.role,
            permissions: {
              viewTeam: manager,
              manageAccount: manager,
              manageDistribution: manager,
              viewAllBookings: manager,
              reassignBooking: manager,
              viewAudit: manager,
              viewNotifications: manager,
              editOwnSchedule: true,
              manageAdministrators: member.role === "OWNER",
            },
          },
        };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Get("businesses/:id/members")
  @Header("Cache-Control", "no-store")
  async members(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        await access.requirePermission(
          userId, teamId, "view_team"
        );

        const rows = await tx.$queryRaw`
          SELECT
            n.id AS "membershipId",
            n."userId",
            u.name,
            n.role::text AS role,
            n.accepted,
            m.active,
            m."excludedFromDistribution",
            m.version,
            s."timeZone"
          FROM "BookingHQMembership" m
          JOIN "Membership" n
            ON n."userId" = m."userId"
            AND n."teamId" = m."teamId"
          JOIN users u ON u.id = m."userId"
          LEFT JOIN "BookingHQSchedule" s
            ON s."userId" = m."userId"
            AND s."teamId" = m."teamId"
          WHERE m."teamId" = ${teamId}
          ORDER BY n.id
        `;

        return { status: "success", data: rows };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Get("businesses/:id/event-types")
  @Header("Cache-Control", "no-store")
  async eventTypes(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        await access.requirePermission(
          userId, teamId, "manage_distribution"
        );

        const rows = await tx.$queryRaw`
          SELECT
            e.id, e.title, e.slug,
            e.length AS "durationMinutes",
            e.hidden,
            e."minimumBookingNotice",
            e."beforeEventBuffer",
            e."afterEventBuffer",
            p.mode::text AS mode,
            p.version,
            COALESCE(
              (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'userId', r."userId",
                    'rank', r.rank
                  )
                  ORDER BY r.rank
                )
                FROM "BookingHQPriority" r
                WHERE r."eventTypeId" = e.id
                  AND r."teamId" = p."teamId"
              ),
              '[]'::jsonb
            ) AS priorities
          FROM "BookingHQEventPolicy" p
          JOIN "EventType" e
            ON e.id = p."eventTypeId"
            AND e."teamId" = p."teamId"
          WHERE p."teamId" = ${teamId}
          ORDER BY e.id
        `;

        return { status: "success", data: rows };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Put("businesses/:id/event-types/:eventTypeId/distribution")
  @Header("Cache-Control", "no-store")
  async updateDistribution(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("eventTypeId") rawEventTypeId: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);
    const eventTypeId = this.businessId(rawEventTypeId);

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      throw new BadRequestException("Invalid distribution input");
    }

    const payload = body as Record<string, unknown>;

    const allowedFields = new Set([
      "mode",
      "userIds",
      "expectedVersion",
    ]);

    const keys = Object.keys(payload);

    if (
      keys.length !== 3 ||
      keys.some(key => !allowedFields.has(key)) ||
      typeof payload.mode !== "string" ||
      !Array.isArray(payload.userIds) ||
      typeof payload.expectedVersion !== "number"
    ) {
      throw new BadRequestException("Invalid distribution input");
    }

    const idempotencyKey =
      request.get("Idempotency-Key") ?? "";

    if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
      throw new BadRequestException(
        "A valid Idempotency-Key header is required"
      );
    }

    const input: DistributionUpdate = {
      mode: payload.mode as DistributionUpdate["mode"],
      userIds: payload.userIds as number[],
      expectedVersion: payload.expectedVersion,
      idempotencyKey,
    };

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '5s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '10s'
        `;

        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        // Reject unauthorized callers before acquiring
        // the account-level mutation lock.
        await access.requirePermission(
          userId,
          teamId,
          "manage_distribution"
        );

        // The mutation service independently rechecks
        // authorization under its transactional locks.
        const data = await updateDistributionInTransaction(
          tx,
          userId,
          teamId,
          eventTypeId,
          input
        );

        return {
          status: "success",
          data,
        };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 5000,
        timeout: 15000,
      })
    );
  }

  private exactBody(
    body: unknown,
    fields: string[],
    optionalFields: string[] = []
  ): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new BadRequestException("Invalid request");
    }

    const payload = body as Record<string, unknown>;
    const keys = Object.keys(payload);

    if (
      fields.some(key => !keys.includes(key)) ||
      keys.some(key =>
        !fields.includes(key) &&
        !optionalFields.includes(key)
      )
    ) {
      throw new BadRequestException("Invalid request fields");
    }

    return payload;
  }

  private requestKey(request: BookingHQRequest): string {
    const key = request.get("Idempotency-Key") ?? "";

    if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) {
      throw new BadRequestException("Invalid idempotency key");
    }

    return key;
  }

  @Get("businesses/:id/activity")
  @Header("Cache-Control", "private, no-store")
  async activity(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Query() query: Record<string, unknown>
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);
    const filters = parseActivityFilters(query);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const member = await access.requireMembership(
          userId, teamId
        );

        const data = await readBookingActivity(
          tx, member, filters
        );

        return { status: "success", data };
      }, {
        isolationLevel: "RepeatableRead",
        maxWait: 2000,
        timeout: 5000,
      })
    );
  }

  @Get("businesses/:id/bookings/:uid/detail")
  @Header("Cache-Control", "private, no-store")
  async bookingDetail(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("uid") uid: string,
    @Query() query: Record<string, unknown>
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    if (
      Object.keys(query).some(key =>
        !["limit", "cursor"].includes(key)
      )
    ) {
      throw new BadRequestException("Invalid history query");
    }

    const filters = parseActivityFilters({
      ...query,
      order: "desc",
    });

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const member = await access.requireMembership(
          userId, teamId
        );

        const data = await readBookingDetail(
          tx, member, uid, filters
        );

        return { status: "success", data };
      }, {
        isolationLevel: "RepeatableRead",
        maxWait: 2000,
        timeout: 5000,
      })
    );
  }

  @Get("businesses/:id/appointments")
  @Header("Cache-Control", "private, no-store")
  async operationalAppointments(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Query() query: Record<string, unknown>
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);
    const filters = parseAppointmentFilters(query);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const member = await access.requireMembership(
          userId, teamId
        );

        const data = await readAppointments(
          tx, member, filters, Date.now()
        );

        return { status: "success", data };
      }, {
        isolationLevel: "RepeatableRead",
        maxWait: 2000,
        timeout: 5000,
      })
    );
  }

  @Get("businesses/:id/bookings")
  @Header("Cache-Control", "no-store")
  async listBookings(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        const member = await access.requireMembership(
          userId, teamId
        );

        const manager =
          member.role === "OWNER" || member.role === "ADMIN";

        const rows = await tx.$queryRaw`
          SELECT
            b.uid,
            b.title,
            b."eventTypeId",
            b."userId" AS "hostUserId",
            b.status::text AS status,
            b."iCalSequence" + 1 AS version,
            (EXTRACT(EPOCH FROM b."startTime") * 1000)
              ::double precision AS start,
            (EXTRACT(EPOCH FROM b."endTime") * 1000)
              ::double precision AS "end"
          FROM "Booking" b
          JOIN "BookingHQEventPolicy" p
            ON p."eventTypeId" = b."eventTypeId"
          WHERE p."teamId" = ${teamId}
            AND b."idempotencyKey" LIKE 'bookinghq:%'
            AND b.metadata->>'bookingHQRequestHash' IS NOT NULL
            AND (${manager} OR b."userId" = ${userId})
          ORDER BY b."startTime", b.id
          LIMIT 200
        `;

        return { status: "success", data: rows };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Post("businesses/:id/event-types/:eventTypeId/availability")
  @Header("Cache-Control", "no-store")
  async availability(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("eventTypeId") rawEventTypeId: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);
    const eventTypeId = this.businessId(rawEventTypeId);

    const payload = this.exactBody(body, ["start"]);

    if (
      typeof payload.start !== "number" ||
      !Number.isSafeInteger(payload.start)
    ) {
      throw new BadRequestException("Invalid appointment time");
    }

    const start = payload.start;

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        await access.requirePermission(
          userId, teamId, "manage_distribution"
        );

        const result = await evaluateAvailability(
          tx, teamId, eventTypeId, start, Date.now()
        );

        // Do not disclose internal host-selection evidence.
        return {
          status: "success",
          data: {
            available: result.hostUserId !== null,
            start: result.start,
            end: result.end,
            policyVersion: result.policyVersion,
          },
        };
      }, { isolationLevel: "RepeatableRead" })
    );
  }

  @Post("businesses/:id/event-types/:eventTypeId/bookings")
  @Header("Cache-Control", "no-store")
  async createDevelopmentBooking(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("eventTypeId") rawEventTypeId: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);
    const eventTypeId = this.businessId(rawEventTypeId);

    const payload = this.exactBody(body, [
      "start", "name", "email", "timeZone",
    ], ["notes"]);

    if (
      typeof payload.start !== "number" ||
      typeof payload.name !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.timeZone !== "string" ||
      (payload.notes !== undefined &&
        typeof payload.notes !== "string")
    ) {
      throw new BadRequestException("Invalid booking request");
    }

    const input = {
      teamId,
      eventTypeId,
      start: payload.start,
      name: payload.name,
      email: payload.email,
      timeZone: payload.timeZone,
      notes: payload.notes,
      requestKey: this.requestKey(request),
    };

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '5s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '10s'
        `;

        const access = new AccountAccessService(
          new PrismaAccountAccessRepository(tx)
        );

        await access.requirePermission(
          userId, teamId, "manage_distribution"
        );

        // Match the lifecycle lock order used by the services.
        await tx.$queryRaw`
          SELECT 1 AS locked
          FROM pg_advisory_xact_lock(856, 1)
        `;

        await tx.$queryRaw`
          SELECT "teamId"
          FROM "BookingHQAccount"
          WHERE "teamId" = ${teamId}
          FOR UPDATE
        `;

        await tx.$queryRaw`
          SELECT n.id
          FROM "Membership" n
          JOIN "BookingHQMembership" m
            ON m."teamId" = n."teamId"
            AND m."userId" = n."userId"
          JOIN users u ON u.id = n."userId"
          WHERE n."teamId" = ${teamId}
            AND n."userId" = ${userId}
          FOR UPDATE OF n, m, u
        `;

        await access.requirePermission(
          userId, teamId, "manage_distribution"
        );

        const result = await createBookingInTransaction(
          tx, input, Date.now(), "development",
          { kind: "staff", userId }
        );

        return {
          status: "success",
          data: result,
        };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 5000,
        timeout: 20000,
      })
    );
  }

  @Get("businesses/:id/bookings/:uid/availability")
  @Header("Cache-Control", "private, no-store")
  async staffReschedulingAvailability(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("uid") uid: string,
    @Query() query: Record<string, unknown>
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '2s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '5s'
        `;

        const input = parseStaffAvailabilityQuery(query);

        const data = await getStaffAvailability(
          tx,
          userId,
          teamId,
          uid,
          input,
          Date.now()
        );

        return { status: "success", data };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 2000,
        timeout: 10000,
      })
    );
  }

  @Post("businesses/:id/bookings/:uid/reschedule")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async rescheduleDevelopmentBooking(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("uid") uid: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    const payload = this.exactBody(
      body,
      ["expectedVersion", "start"],
      ["reason"]
    );

    if (
      typeof payload.expectedVersion !== "number" ||
      typeof payload.start !== "number" ||
      (
        payload.reason !== undefined &&
        typeof payload.reason !== "string"
      )
    ) {
      throw new BadRequestException(
        "Invalid rescheduling request"
      );
    }

    const input = {
      expectedVersion: payload.expectedVersion,
      start: payload.start,
      reason: payload.reason,
      idempotencyKey: this.requestKey(request),
    };

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '5s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '10s'
        `;

        const data = await rescheduleStaffBooking(
          tx,
          userId,
          teamId,
          uid,
          input,
          Date.now()
        );

        return { status: "success", data };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 5000,
        timeout: 20000,
      })
    );
  }

  @Post("businesses/:id/bookings/:uid/cancel")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async cancelDevelopmentBooking(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("uid") uid: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    const payload = this.exactBody(
      body,
      ["expectedVersion"],
      ["reason"]
    );

    if (
      typeof payload.expectedVersion !== "number" ||
      (
        payload.reason !== undefined &&
        typeof payload.reason !== "string"
      )
    ) {
      throw new BadRequestException(
        "Invalid cancellation request"
      );
    }

    const input = {
      expectedVersion: payload.expectedVersion,
      reason: payload.reason,
      idempotencyKey: this.requestKey(request),
    };

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '5s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '10s'
        `;

        const data = await cancelStaffBooking(
          tx,
          userId,
          teamId,
          uid,
          input,
          Date.now()
        );

        return { status: "success", data };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 5000,
        timeout: 20000,
      })
    );
  }

  @Post("businesses/:id/bookings/:uid/reassign")
  @Header("Cache-Control", "no-store")
  async reassignDevelopmentBooking(
    @Req() request: BookingHQRequest,
    @Param("id") rawId: string,
    @Param("uid") uid: string,
    @Body() body: unknown
  ) {
    const userId = this.identity(request);
    const teamId = this.businessId(rawId);

    const payload = this.exactBody(body, [
      "toUserId", "reason", "expectedVersion",
    ]);

    if (
      typeof payload.toUserId !== "number" ||
      typeof payload.reason !== "string" ||
      typeof payload.expectedVersion !== "number"
    ) {
      throw new BadRequestException("Invalid reassignment request");
    }

    const input = {
      toUserId: payload.toUserId,
      reason: payload.reason,
      expectedVersion: payload.expectedVersion,
      idempotencyKey: this.requestKey(request),
    };

    return this.protect(() =>
      this.database.prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SET LOCAL lock_timeout = '5s'
        `;

        await tx.$executeRaw`
          SET LOCAL statement_timeout = '10s'
        `;

        const data = await reassignBookingInTransaction(
          tx, userId, teamId, uid, input, Date.now()
        );

        return { status: "success", data };
      }, {
        isolationLevel: "ReadCommitted",
        maxWait: 5000,
        timeout: 20000,
      })
    );
  }
}
