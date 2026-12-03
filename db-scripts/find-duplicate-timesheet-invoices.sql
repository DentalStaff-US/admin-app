-- Read-only. Lists every timesheet billed by more than one live (non-void)
-- invoice, with each invoice's status, amounts and Stripe id.
--
-- Run this BEFORE applying migration 0074 (invoice_one_live_per_timesheet_idx):
-- the unique index cannot be built while any of these rows exist. For each
-- timesheet, keep ONE invoice (normally the oldest one that was paid), then:
--   * refund the extra PAID invoices from their invoice page ("Refund…"). Once a
--     duplicate's payments are fully refunded the app voids that invoice for you
--     (Stripe keeps showing it `paid` — Stripe can't void a paid invoice), and
--   * void the extra UNPAID invoices from their invoice page ("Void…").
-- Re-run until it returns no rows, then apply the migration.

SELECT
	i.timesheet_id,
	cc.company_name,
	t.week_begin_date,
	t.status                                 AS timesheet_status,
	i.invoice_number,
	i.id                                     AS invoice_id,
	i.invoice_type,
	i.status,
	i.amount_due,
	i.amount_paid,
	i.paid_at,
	i.created_at,
	i.stripe_invoice_id,
	count(*) OVER (PARTITION BY i.timesheet_id) AS live_invoices_for_timesheet
FROM invoices i
JOIN timesheets t ON t.id = i.timesheet_id
LEFT JOIN LATERAL (
	SELECT company_name FROM client_companies c
	WHERE c.client_id = i.client_id ORDER BY c.created_at LIMIT 1
) cc ON true
WHERE i.status <> 'void'
  AND i.timesheet_id IN (
	SELECT timesheet_id FROM invoices
	WHERE timesheet_id IS NOT NULL AND status <> 'void'
	GROUP BY timesheet_id HAVING count(*) > 1
  )
ORDER BY i.timesheet_id, i.created_at;

-- Orphans that never got a row of ours can only be found in Stripe:
--   Stripe Dashboard → Invoices → search  metadata['timesheetId']:'<timesheet id>'
