-- The stored "wizard finished" mark is gone (2026-12-07): the wizard shows from the account's own state (two-step sign-in set up or not).
DELETE FROM user_kv WHERE key = 'wizard_done';
