-- Run ONCE per database, right after the migration that creates
-- paper_invoice_number_seq (and before anyone creates a paper invoice).
--
-- Moves the sequence past the highest existing PAPER-<year>-<n> number so new
-- paper invoices continue the series instead of colliding with it. Safe to
-- re-run: it only ever moves the sequence forward.
--
-- (invoice_number_seq needs nothing: it starts at 1000000, above every legacy
-- 6-digit INV- number.)

SELECT setval(
	'paper_invoice_number_seq',
	GREATEST(
		(SELECT last_value FROM paper_invoice_number_seq),
		COALESCE(
			(SELECT max((regexp_match(invoice_number, '^PAPER-\d{4}-(\d+)$'))[1]::bigint)
			 FROM invoices
			 WHERE invoice_number ~ '^PAPER-\d{4}-\d+$'),
			999
		)
	)
);

-- Check: the next paper invoice will be this number + 1.
SELECT last_value FROM paper_invoice_number_seq;
