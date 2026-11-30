import { createHash } from "node:crypto";

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";

import type { Request } from "express";

import { PrismaWriteService } from "@/modules/prisma/prisma-write.service";

export interface BookingHQRequest extends Request {
  bookingHQUserId?: number;
}

@Injectable()
export class BookingHQAuthGuard implements CanActivate {
  constructor(private readonly database: PrismaWriteService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (
      process.env.NODE_ENV !== "development" ||
      process.env.BOOKINGHQ_ENABLE_DEV_API !== "true"
    ) {
      throw new NotFoundException("Not found");
    }

    const request = context
      .switchToHttp()
      .getRequest<BookingHQRequest>();

    const response = context.switchToHttp().getResponse();

    response.setHeader("Cache-Control", "no-store");

    const authorization = request.get("Authorization") ?? "";

    const match = /^Bearer cal_([a-f0-9]{32})$/.exec(
      authorization
    );

    if (!match) {
      throw new UnauthorizedException("Authentication required");
    }

    const hash = createHash("sha256")
      .update(match[1], "utf8")
      .digest("hex");

    const rows = await this.database.prisma.$queryRaw<
      { userId: number }[]
    >`
      SELECT k."userId"
      FROM "ApiKey" k
      JOIN users u ON u.id = k."userId"
      WHERE k."hashedKey" = ${hash}
        AND k."teamId" IS NULL
        AND k."appId" IS NULL
        AND k."expiresAt" IS NOT NULL
        AND k."expiresAt" >
          (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        AND u.locked = false
        AND u."emailVerified" IS NOT NULL
        AND u.email LIKE 'bookinghq-%@example.invalid'
    `;

    if (rows.length !== 1) {
      throw new UnauthorizedException("Authentication required");
    }

    request.bookingHQUserId = rows[0].userId;

    return true;
  }
}
