BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "Booking"
ADD COLUMN "bookingHQBeforeBufferMinutes" integer,
ADD COLUMN "bookingHQAfterBufferMinutes" integer;

UPDATE "Booking" b
SET
    "bookingHQBeforeBufferMinutes" = COALESCE(
        (
            SELECT e."beforeEventBuffer"
            FROM "EventType" e
            WHERE e.id = b."eventTypeId"
        ),
        0
    ),
    "bookingHQAfterBufferMinutes" = COALESCE(
        (
            SELECT e."afterEventBuffer"
            FROM "EventType" e
            WHERE e.id = b."eventTypeId"
        ),
        0
    );

ALTER TABLE "Booking"
ALTER COLUMN "bookingHQBeforeBufferMinutes" SET NOT NULL,
ALTER COLUMN "bookingHQAfterBufferMinutes" SET NOT NULL;

ALTER TABLE "Booking"
ALTER COLUMN "bookingHQBeforeBufferMinutes" SET DEFAULT 0,
ALTER COLUMN "bookingHQAfterBufferMinutes" SET DEFAULT 0;

ALTER TABLE "Booking"
ADD CONSTRAINT bookinghq_valid_buffer_snapshot
CHECK (
    "bookingHQBeforeBufferMinutes" BETWEEN 0 AND 1440
    AND
    "bookingHQAfterBufferMinutes" BETWEEN 0 AND 1440
);

ALTER TABLE "Booking"
ADD CONSTRAINT bookinghq_valid_booking_interval
CHECK ("endTime" > "startTime");

CREATE FUNCTION bookinghq_snapshot_booking_buffers()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
    before_minutes integer;
    after_minutes integer;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW."eventTypeId" IS NOT DISTINCT FROM OLD."eventTypeId"
            OR NEW."eventTypeId" IS NULL
        THEN
            IF NEW."bookingHQBeforeBufferMinutes"
                IS DISTINCT FROM OLD."bookingHQBeforeBufferMinutes"
                OR NEW."bookingHQAfterBufferMinutes"
                IS DISTINCT FROM OLD."bookingHQAfterBufferMinutes"
            THEN
                RAISE EXCEPTION 'Booking buffer snapshots cannot be edited directly'
                    USING ERRCODE = '23514';
            END IF;

            RETURN NEW;
        END IF;
    END IF;

    SELECT
        "beforeEventBuffer",
        "afterEventBuffer"
    INTO before_minutes, after_minutes
    FROM "EventType"
    WHERE id = NEW."eventTypeId";

    NEW."bookingHQBeforeBufferMinutes" :=
        COALESCE(before_minutes, 0);

    NEW."bookingHQAfterBufferMinutes" :=
        COALESCE(after_minutes, 0);

    RETURN NEW;
END;
$function$;

CREATE TRIGGER bookinghq_snapshot_booking_buffers_trigger
BEFORE INSERT OR UPDATE OF
    "eventTypeId",
    "bookingHQBeforeBufferMinutes",
    "bookingHQAfterBufferMinutes"
ON "Booking"
FOR EACH ROW
EXECUTE FUNCTION bookinghq_snapshot_booking_buffers();

ALTER TABLE "Booking"
ADD CONSTRAINT bookinghq_no_overlapping_host_bookings
EXCLUDE USING gist (
    "userId" WITH =,
    tsrange(
        "startTime" -
            "bookingHQBeforeBufferMinutes" * INTERVAL '1 minute',
        "endTime" +
            "bookingHQAfterBufferMinutes" * INTERVAL '1 minute',
        '[)'
    ) WITH &&
)
WHERE (
    "userId" IS NOT NULL
    AND status IN ('accepted', 'pending', 'awaiting_host')
);

COMMIT;
