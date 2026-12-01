CREATE TABLE "BookingHQPublicBusiness" (
    "teamId" INTEGER NOT NULL,
    "businessSlug" VARCHAR(63) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingHQPublicBusiness_pkey"
        PRIMARY KEY ("teamId"),

    CONSTRAINT "BookingHQPublicBusiness_version_check"
        CHECK ("version" >= 1),

    CONSTRAINT "BookingHQPublicBusiness_slug_check"
        CHECK (
            "businessSlug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
            AND "businessSlug" NOT IN (
                'api', 'admin', 'dashboard', 'embed',
                'login', 'logout', 'signup', 'register',
                'booking', 'bookings', 'demo', 'settings',
                'assets', 'auth', 'health', 'public',
                'support', 'reset-password', 'forgot-password'
            )
        ),

    CONSTRAINT "BookingHQPublicBusiness_account_fkey"
        FOREIGN KEY ("teamId")
        REFERENCES "BookingHQAccount" ("teamId")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BookingHQPublicBusiness_businessSlug_key"
    ON "BookingHQPublicBusiness" ("businessSlug");

CREATE UNIQUE INDEX "BookingHQPublicBusiness_teamId_businessSlug_key"
    ON "BookingHQPublicBusiness" ("teamId", "businessSlug");

CREATE TABLE "BookingHQPublicEvent" (
    "eventTypeId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "businessSlug" VARCHAR(63) NOT NULL,
    "eventSlug" VARCHAR(63) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingHQPublicEvent_pkey"
        PRIMARY KEY ("eventTypeId"),

    CONSTRAINT "BookingHQPublicEvent_version_check"
        CHECK ("version" >= 1),

    CONSTRAINT "BookingHQPublicEvent_businessSlug_check"
        CHECK (
            "businessSlug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
            AND "businessSlug" NOT IN (
                'api', 'admin', 'dashboard', 'embed',
                'login', 'logout', 'signup', 'register',
                'booking', 'bookings', 'demo', 'settings',
                'assets', 'auth', 'health', 'public',
                'support', 'reset-password', 'forgot-password'
            )
        ),

    CONSTRAINT "BookingHQPublicEvent_eventSlug_check"
        CHECK (
            "eventSlug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
        ),

    CONSTRAINT "BookingHQPublicEvent_policy_fkey"
        FOREIGN KEY ("eventTypeId", "teamId")
        REFERENCES "BookingHQEventPolicy" ("eventTypeId", "teamId")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BookingHQPublicEvent_eventTypeId_teamId_key"
    ON "BookingHQPublicEvent" ("eventTypeId", "teamId");

CREATE UNIQUE INDEX "BookingHQPublicEvent_businessSlug_eventSlug_key"
    ON "BookingHQPublicEvent" ("businessSlug", "eventSlug");

CREATE INDEX "BookingHQPublicEvent_teamId_enabled_idx"
    ON "BookingHQPublicEvent" ("teamId", "enabled");

ALTER TABLE "BookingHQPublicEvent"
    ADD CONSTRAINT "BookingHQPublicEvent_business_fkey"
    FOREIGN KEY ("teamId", "businessSlug")
    REFERENCES "BookingHQPublicBusiness" ("teamId", "businessSlug")
    ON DELETE RESTRICT ON UPDATE CASCADE;
