import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  ServiceUnavailableException,
  Get,
  Header,
  HttpException,
  NotFoundException,
  Param,
  Query,
  VERSION_NEUTRAL,
} from "@nestjs/common";

import { PrismaWriteService } from "@/modules/prisma/prisma-write.service";

import {
  PublicEventError,
  resolvePublicEvent,
  publicEventDetails,
} from "./public-event.repository";

import {
  getPublicAvailability,
} from "./public-availability.service";

import {
  AvailabilityError,
} from "./availability.repository";

import {
  createPublicBooking,
} from "./public-booking.service";

import {
  BookingCreationError,
} from "./booking-creation.service";

import {
  validGuestToken,
} from "./guest-credential.service";

@Controller({
  path: "api/bookinghq/public/v1",
  version: VERSION_NEUTRAL,
})
export class PublicBookingController {
  constructor(
    private readonly database: PrismaWriteService
  ) {}

  private requireDevelopmentActivation(): void {
    if (
      process.env.NODE_ENV !== "development" ||
      process.env.BOOKINGHQ_ENABLE_PUBLIC_DEV_API !== "true"
    ) {
      throw new NotFoundException("Not found");
    }
  }

  private async protect<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof PublicEventError ||
        error instanceof AvailabilityError ||
        error instanceof BookingCreationError
      ) {
        throw new HttpException(
          error.message,
          error.status
        );
      }

      throw error;
    }
  }

  @Get(":businessSlug/:eventSlug")
  @Header("Cache-Control", "no-store")
  async event(
    @Param("businessSlug") businessSlug: string,
    @Param("eventSlug") eventSlug: string
  ) {
    this.requireDevelopmentActivation();

    return this.protect(() =>
      this.database.prisma.$transaction(
        async tx => {
          const event = await resolvePublicEvent(
            tx,
            businessSlug,
            eventSlug
          );

          return {
            status: "success",
            data: publicEventDetails(event),
          };
        },
        {
          isolationLevel: "RepeatableRead",
          maxWait: 2000,
          timeout: 5000,
        }
      )
    );
  }

  @Get(":businessSlug/:eventSlug/availability")
  @Header("Cache-Control", "no-store")
  async availability(
    @Param("businessSlug") businessSlug: string,
    @Param("eventSlug") eventSlug: string,
    @Query() query: Record<string, unknown>
  ) {
    this.requireDevelopmentActivation();

    const allowed = [
      "startDate",
      "endDate",
      "timeZone",
    ];

    const keys = Object.keys(query);

    if (
      keys.length !== allowed.length ||
      keys.some(key => !allowed.includes(key)) ||
      typeof query.startDate !== "string" ||
      typeof query.endDate !== "string" ||
      typeof query.timeZone !== "string"
    ) {
      throw new BadRequestException(
        "Invalid availability request"
      );
    }

    const input = {
      startDate: query.startDate,
      endDate: query.endDate,
      timeZone: query.timeZone,
    };

    return this.protect(() =>
      this.database.prisma.$transaction(
        async tx => {
          const data = await getPublicAvailability(
            tx,
            businessSlug,
            eventSlug,
            input,
            Date.now()
          );

          return {
            status: "success",
            data,
          };
        },
        {
          isolationLevel: "RepeatableRead",
          maxWait: 2000,
          timeout: 5000,
        }
      )
    );
  }

  @Post(":businessSlug/:eventSlug/bookings")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Header("Referrer-Policy", "no-referrer")
  async create(
    @Param("businessSlug") businessSlug: string,
    @Param("eventSlug") eventSlug: string,
    @Headers("idempotency-key") requestKey: unknown,
    @Body() body: unknown
  ) {
    this.requireDevelopmentActivation();

    if (
      process.env.BOOKINGHQ_ENABLE_PUBLIC_BOOKING_DEV !== "true"
    ) {
      throw new NotFoundException("Not found");
    }

    const secret =
      process.env.BOOKINGHQ_GUEST_TOKEN_SECRET;

    if (!validGuestToken(secret)) {
      throw new ServiceUnavailableException(
        "Booking service unavailable"
      );
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !validGuestToken(requestKey)
    ) {
      throw new BadRequestException(
        "Invalid booking request"
      );
    }

    const input = body as Record<string, unknown>;

    const allowed = [
      "start",
      "name",
      "email",
      "timeZone",
    ];

    const keys = Object.keys(input);

    if (
      keys.length !== allowed.length ||
      keys.some(key => !allowed.includes(key)) ||
      typeof input.start !== "number" ||
      !Number.isSafeInteger(input.start) ||
      typeof input.name !== "string" ||
      input.name.length > 100 ||
      typeof input.email !== "string" ||
      input.email.length > 254 ||
      typeof input.timeZone !== "string" ||
      input.timeZone.length > 100
    ) {
      throw new BadRequestException(
        "Invalid booking request"
      );
    }

    const request = {
      start: input.start,
      name: input.name,
      email: input.email,
      timeZone: input.timeZone,
      requestKey,
    };

    return this.protect(() =>
      this.database.prisma.$transaction(
        async tx => {
          const data = await createPublicBooking(
            tx,
            businessSlug,
            eventSlug,
            request,
            Date.now(),
            secret
          );

          return {
            status: "success",
            data,
          };
        },
        {
          isolationLevel: "ReadCommitted",
          maxWait: 2000,
          timeout: 10000,
        }
      )
    );
  }
}
