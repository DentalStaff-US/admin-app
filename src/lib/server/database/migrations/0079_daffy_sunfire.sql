CREATE TYPE "public"."money_ledger_kind" AS ENUM('INVOICE_CREATED', 'INVOICE_FINALIZED', 'INVOICE_VOIDED', 'PAYMENT_PROCESSING', 'PAYMENT_SUCCEEDED', 'PAYMENT_FAILED', 'REFUND', 'DISPUTE_OPENED', 'DISPUTE_CLOSED', 'PAPER_PAYMENT', 'PAPER_REVERSAL', 'PAYOUT_PAID', 'PAYOUT_FAILED', 'AFFILIATE_TRANSFER');--> statement-breakpoint
CREATE TYPE "public"."money_ledger_source" AS ENUM('WEBHOOK', 'ACTION', 'SYNC', 'BACKFILL');--> statement-breakpoint
CREATE TABLE "money_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "money_ledger_kind" NOT NULL,
	"source" "money_ledger_source" NOT NULL,
	"dedupe_key" text NOT NULL,
	"invoice_id" uuid,
	"invoice_payment_id" uuid,
	"stripe_payout_id" text,
	"affiliate_payout_id" text,
	"currency" text DEFAULT 'usd' NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"stripe_object_id" text,
	"actor_user_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "money_ledger" ADD CONSTRAINT "money_ledger_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_ledger" ADD CONSTRAINT "money_ledger_invoice_payment_id_invoice_payments_id_fk" FOREIGN KEY ("invoice_payment_id") REFERENCES "public"."invoice_payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_ledger" ADD CONSTRAINT "money_ledger_stripe_payout_id_stripe_payouts_id_fk" FOREIGN KEY ("stripe_payout_id") REFERENCES "public"."stripe_payouts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_ledger" ADD CONSTRAINT "money_ledger_affiliate_payout_id_affiliate_payouts_id_fk" FOREIGN KEY ("affiliate_payout_id") REFERENCES "public"."affiliate_payouts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_ledger" ADD CONSTRAINT "money_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "money_ledger_dedupe_uidx" ON "money_ledger" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "money_ledger_invoice_idx" ON "money_ledger" USING btree ("invoice_id","occurred_at");--> statement-breakpoint
CREATE INDEX "money_ledger_kind_idx" ON "money_ledger" USING btree ("kind","occurred_at");