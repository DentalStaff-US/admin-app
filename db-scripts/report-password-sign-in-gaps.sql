-- READ-ONLY report. Changes nothing. Run on any database.
--
-- Since the Better Auth cutover (2026-06-14) sign-in reads the password from
-- `account` (provider_id = 'credential'), not users.password. Until the fix in
-- fix/password-writes-account, three paths still wrote only users.password:
--   - Settings → Security → Update password (the change never took effect)
--   - Admin → Create client / Create professional (no sign-in row at all)
--   - CSV user import (no sign-in row; deliberately left that way, because
--     imports set a shared default password)
--
-- Nobody here needs a database repair:
--   no_sign_in_row          → "Forgot password" creates the sign-in row
--                             (Better Auth does this when it's missing).
--   settings_change_ignored → their PREVIOUS password still works; a reset
--                             or a Settings change after the fix sets a new one.
-- A mismatch can also mean the user reset via "Forgot password" (which updates
-- only `account`): those people are fine. Compare the dates before contacting anyone.

SELECT
	CASE WHEN account.id IS NULL THEN 'no_sign_in_row' ELSE 'settings_change_ignored' END AS issue,
	users.id,
	users.email,
	users.role,
	users.created_at,
	users.updated_at AS user_row_updated,
	account.updated_at AS sign_in_row_updated
FROM users
LEFT JOIN account ON account.user_id = users.id AND account.provider_id = 'credential'
WHERE users.password IS NOT NULL
	AND (account.id IS NULL OR users.password IS DISTINCT FROM account.password)
ORDER BY issue, users.created_at;
