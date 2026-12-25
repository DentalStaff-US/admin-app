CREATE TYPE "public"."permission_effect" AS ENUM('GRANT', 'REVOKE');--> statement-breakpoint
CREATE TABLE "role_permission_overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text,
	"role_key" text NOT NULL,
	"permission" text NOT NULL,
	"effect" "permission_effect" NOT NULL,
	"reason" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_permission_overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"permission" text NOT NULL,
	"effect" "permission_effect" NOT NULL,
	"reason" text,
	"expires_at" timestamp with time zone,
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "role_permission_overrides" ADD CONSTRAINT "role_permission_overrides_client_id_client_profiles_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permission_overrides" ADD CONSTRAINT "role_permission_overrides_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_permission_overrides" ADD CONSTRAINT "user_permission_overrides_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_permission_overrides" ADD CONSTRAINT "user_permission_overrides_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "role_permission_overrides_platform_idx" ON "role_permission_overrides" USING btree ("role_key","permission") WHERE "role_permission_overrides"."client_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "role_permission_overrides_practice_idx" ON "role_permission_overrides" USING btree ("client_id","role_key","permission") WHERE "role_permission_overrides"."client_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "user_permission_overrides_user_permission_idx" ON "user_permission_overrides" USING btree ("user_id","permission");