CREATE TYPE "public"."invoice_payment_status" AS ENUM('REQUIRES_ACTION', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "public"."payment_funds_status" AS ENUM('PENDING', 'AVAILABLE', 'IN_TRANSIT', 'PAID_OUT', 'PAYOUT_FAILED');--> statement-breakpoint
CREATE TYPE "public"."stripe_payout_status" AS ENUM('PENDING', 'IN_TRANSIT', 'PAID', 'FAILED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "public"."webhook_event_status" AS ENUM('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED');--> statement-breakpoint
CREATE SEQUENCE "public"."invoice_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1000000 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "public"."paper_invoice_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1000 CACHE 1;--> statement-breakpoint
CREATE TABLE "invoice_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"stripe_payment_intent_id" text NOT NULL,
	"stripe_charge_id" text,
	"payment_method_type" text,
	"status" "invoice_payment_status" NOT NULL,
	"funds_status" "payment_funds_status",
	"currency" text DEFAULT 'usd' NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"amount_refunded" numeric(10, 2) DEFAULT '0' NOT NULL,
	"fee" numeric(10, 2),
	"net" numeric(10, 2),
	"balance_transaction_id" text,
	"available_on" timestamp with time zone,
	"payout_id" text,
	"dispute_id" text,
	"dispute_status" text,
	"dispute_reason" text,
	"dispute_evidence_due_by" timestamp with time zone,
	"failure_code" text,
	"failure_message" text,
	"initiated_at" timestamp with time zone NOT NULL,
	"succeeded_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_payments_stripe_payment_intent_id_unique" UNIQUE("stripe_payment_intent_id")
);
--> statement-breakpoint
CREATE TABLE "stripe_payouts" (
	"id" text PRIMARY KEY NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"status" "stripe_payout_status" NOT NULL,
	"method" text,
	"automatic" boolean DEFAULT true NOT NULL,
	"arrival_date" date,
	"stripe_created_at" timestamp with time zone NOT NULL,
	"failure_code" text,
	"failure_message" text,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text DEFAULT 'stripe' NOT NULL,
	"type" text NOT NULL,
	"object_id" text,
	"livemode" boolean DEFAULT false NOT NULL,
	"provider_created_at" timestamp with time zone NOT NULL,
	"status" "webhook_event_status" DEFAULT 'RECEIVED' NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "stripe_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_payout_id_stripe_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."stripe_payouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_payments_invoice_idx" ON "invoice_payments" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "invoice_payments_status_idx" ON "invoice_payments" USING btree ("status");--> statement-breakpoint
CREATE INDEX "invoice_payments_funds_status_idx" ON "invoice_payments" USING btree ("funds_status");--> statement-breakpoint
CREATE INDEX "invoice_payments_payout_idx" ON "invoice_payments" USING btree ("payout_id");--> statement-breakpoint
CREATE INDEX "invoice_payments_charge_idx" ON "invoice_payments" USING btree ("stripe_charge_id");--> statement-breakpoint
CREATE INDEX "invoice_payments_succeeded_idx" ON "invoice_payments" USING btree ("succeeded_at");--> statement-breakpoint
CREATE INDEX "stripe_payouts_status_idx" ON "stripe_payouts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "stripe_payouts_arrival_idx" ON "stripe_payouts" USING btree ("arrival_date");--> statement-breakpoint
CREATE INDEX "webhook_events_status_idx" ON "webhook_events" USING btree ("status","received_at");--> statement-breakpoint
CREATE INDEX "webhook_events_object_idx" ON "webhook_events" USING btree ("object_id");