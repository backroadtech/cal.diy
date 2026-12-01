CREATE TABLE "BookingHQGuestCredential" (
    "bookingId" INTEGER NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "BookingHQGuestCredential_pkey"
        PRIMARY KEY ("bookingId"),

    CONSTRAINT "BookingHQGuestCredential_booking_fkey"
        FOREIGN KEY ("bookingId")
        REFERENCES "Booking" ("id")
        ON DELETE CASCADE ON UPDATE CASCADE,

    CONSTRAINT "BookingHQGuestCredential_hash_check"
        CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),

    CONSTRAINT "BookingHQGuestCredential_expiry_check"
        CHECK ("expiresAt" > "createdAt"),

    CONSTRAINT "BookingHQGuestCredential_revocation_check"
        CHECK (
            "revokedAt" IS NULL
            OR "revokedAt" >= "createdAt"
        )
);

CREATE UNIQUE INDEX "BookingHQGuestCredential_tokenHash_key"
    ON "BookingHQGuestCredential" ("tokenHash");

CREATE INDEX "BookingHQGuestCredential_expiresAt_idx"
    ON "BookingHQGuestCredential" ("expiresAt");
