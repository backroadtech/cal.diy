BEGIN;

ALTER TABLE "Booking"
ADD COLUMN "bookingHQCustomerNotes" TEXT;

ALTER TABLE "Booking"
ADD CONSTRAINT bookinghq_customer_notes_length
CHECK (
    "bookingHQCustomerNotes" IS NULL
    OR char_length("bookingHQCustomerNotes") <= 1000
);

ALTER TABLE "Booking"
ADD CONSTRAINT "BookingHQ_Booking_id_eventTypeId_key"
UNIQUE ("id", "eventTypeId");

CREATE TABLE "BookingHQActivity" (
    "id" UUID PRIMARY KEY,
    "teamId" INTEGER NOT NULL,
    "bookingId" INTEGER NOT NULL,
    "eventTypeId" INTEGER NOT NULL,
    "eventTitle" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL
        DEFAULT clock_timestamp(),

    "actorKind" TEXT NOT NULL,
    "actorUserId" INTEGER,

    "bookingVersion" INTEGER NOT NULL,

    "previousStart" TIMESTAMPTZ(3),
    "previousEnd" TIMESTAMPTZ(3),
    "previousHostUserId" INTEGER,

    "currentStart" TIMESTAMPTZ(3) NOT NULL,
    "currentEnd" TIMESTAMPTZ(3) NOT NULL,
    "currentHostUserId" INTEGER NOT NULL,

    CONSTRAINT bookinghq_activity_booking_version_unique
        UNIQUE ("bookingId", "bookingVersion"),

    CONSTRAINT bookinghq_activity_booking_fkey
        FOREIGN KEY ("bookingId", "eventTypeId")
        REFERENCES "Booking" ("id", "eventTypeId")
        ON DELETE RESTRICT ON UPDATE RESTRICT,

    CONSTRAINT bookinghq_activity_policy_fkey
        FOREIGN KEY ("eventTypeId", "teamId")
        REFERENCES "BookingHQEventPolicy" ("eventTypeId", "teamId")
        ON DELETE RESTRICT ON UPDATE RESTRICT,

    CONSTRAINT bookinghq_activity_actor_fkey
        FOREIGN KEY ("actorUserId", "teamId")
        REFERENCES "BookingHQMembership" ("userId", "teamId")
        ON DELETE RESTRICT ON UPDATE RESTRICT,

    CONSTRAINT bookinghq_activity_current_host_fkey
        FOREIGN KEY ("currentHostUserId", "teamId")
        REFERENCES "BookingHQMembership" ("userId", "teamId")
        ON DELETE RESTRICT ON UPDATE RESTRICT,

    CONSTRAINT bookinghq_activity_previous_host_fkey
        FOREIGN KEY ("previousHostUserId", "teamId")
        REFERENCES "BookingHQMembership" ("userId", "teamId")
        ON DELETE RESTRICT ON UPDATE RESTRICT,

    CONSTRAINT bookinghq_activity_type_check
        CHECK (
            "type" IN (
                'booked',
                'rescheduled',
                'cancelled',
                'reassigned'
            )
        ),

    CONSTRAINT bookinghq_activity_actor_check
        CHECK (
            (
                "actorKind" = 'staff'
                AND "actorUserId" IS NOT NULL
            )
            OR (
                "actorKind" IN ('customer', 'system')
                AND "actorUserId" IS NULL
            )
        ),

    CONSTRAINT bookinghq_activity_version_check
        CHECK (
            ("type" = 'booked' AND "bookingVersion" = 1)
            OR
            ("type" <> 'booked' AND "bookingVersion" >= 2)
        ),

    CONSTRAINT bookinghq_activity_current_range_check
        CHECK ("currentEnd" > "currentStart"),

    CONSTRAINT bookinghq_activity_previous_state_check
        CHECK (
            (
                "type" = 'booked'
                AND "previousStart" IS NULL
                AND "previousEnd" IS NULL
                AND "previousHostUserId" IS NULL
            )
            OR (
                "type" <> 'booked'
                AND "previousStart" IS NOT NULL
                AND "previousEnd" IS NOT NULL
                AND "previousHostUserId" IS NOT NULL
                AND "previousEnd" > "previousStart"
            )
        ),

    CONSTRAINT bookinghq_activity_transition_check
        CHECK (
            "type" = 'booked'
            OR (
                "type" = 'rescheduled'
                AND "previousStart" <> "currentStart"
                AND ("previousEnd" - "previousStart")
                    = ("currentEnd" - "currentStart")
            )
            OR (
                "type" = 'reassigned'
                AND "previousHostUserId" <> "currentHostUserId"
                AND "previousStart" = "currentStart"
                AND "previousEnd" = "currentEnd"
                AND "actorKind" = 'staff'
            )
            OR (
                "type" = 'cancelled'
                AND "previousStart" = "currentStart"
                AND "previousEnd" = "currentEnd"
                AND "previousHostUserId" = "currentHostUserId"
            )
        )
);

CREATE INDEX bookinghq_activity_business_timeline_idx
ON "BookingHQActivity" (
    "teamId", "occurredAt" DESC, "id" DESC
);

CREATE INDEX bookinghq_activity_booking_timeline_idx
ON "BookingHQActivity" (
    "bookingId", "occurredAt" DESC, "id" DESC
);

CREATE INDEX bookinghq_activity_business_type_idx
ON "BookingHQActivity" (
    "teamId", "type", "occurredAt" DESC, "id" DESC
);

CREATE FUNCTION bookinghq_reject_activity_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'BookingHQ activity is append-only'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER bookinghq_activity_append_only
BEFORE UPDATE OR DELETE ON "BookingHQActivity"
FOR EACH ROW
EXECUTE FUNCTION bookinghq_reject_activity_mutation();

CREATE TRIGGER bookinghq_activity_no_truncate
BEFORE TRUNCATE ON "BookingHQActivity"
FOR EACH STATEMENT
EXECUTE FUNCTION bookinghq_reject_activity_mutation();

COMMIT;
