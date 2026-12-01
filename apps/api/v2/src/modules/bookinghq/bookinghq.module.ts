import { PublicBookingController } from "./public-booking.controller";
import { Module } from "@nestjs/common";

import { PrismaModule } from "@/modules/prisma/prisma.module";

import { BookingHQAuthGuard } from "./bookinghq-auth.guard";
import { BookingHQController } from "./bookinghq.controller";

@Module({
  imports: [PrismaModule],
  controllers: [BookingHQController, PublicBookingController],
  providers: [BookingHQAuthGuard],
})
export class BookingHQModule {}
