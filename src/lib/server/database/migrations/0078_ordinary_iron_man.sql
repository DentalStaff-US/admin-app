ALTER TABLE "timesheets" ADD COLUMN "wages_paid_at" timestamp with time zone;--> statement-breakpoint
-- Backfill already-paid sheets: the latest "marked paid" entry in the audit
-- ledger, else the sheet's last update (the best record of when it happened).
UPDATE "timesheets" t
SET "wages_paid_at" = COALESCE(
	(
		SELECT max(ah."created_at")
		FROM "action_history" ah
		WHERE ah."entity_type" = 'TIMESHEETS'
			AND ah."entity_id" = t."id"
			AND ah."metadata"->>'field' = 'wagesStatus'
			AND ah."metadata"->>'to' = 'WAGES_PAID'
	),
	t."updated_at"
)
WHERE t."wages_status" = 'WAGES_PAID' AND t."wages_paid_at" IS NULL;
