import {
  BadRequestException,
  Controller,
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
        error instanceof AvailabilityError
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
}
