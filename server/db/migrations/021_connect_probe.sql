-- Connect a computer: what a machine's ssh session really is (found on a laptop whose sshd was Cygwin's: the generated context said
-- "cmd or PowerShell", the shell was bash with TEMP empty, and a PowerShell line built on $env:TEMP deleted most of C:).
-- login_shell: 'cmd' | 'powershell' | 'unix' | '' (not known); first what the installer saw, then what the member's workspace found when it
-- signed in (probed_at = unix seconds of the last sign-in probe, 0 = never; probe_error = why that sign-in failed, '' = it worked).
-- env_empty: the comma-separated names of TEMP / TMP / USERPROFILE that are empty in that session.
-- hw_hash: sha256 of the computer's hardware id (Windows: the firmware UUID), so a reinstalled computer replaces its old entry.
ALTER TABLE machines ADD COLUMN login_shell TEXT NOT NULL DEFAULT '';
ALTER TABLE machines ADD COLUMN env_empty TEXT NOT NULL DEFAULT '';
ALTER TABLE machines ADD COLUMN probed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE machines ADD COLUMN probe_error TEXT NOT NULL DEFAULT '';
ALTER TABLE machines ADD COLUMN hw_hash TEXT NOT NULL DEFAULT '';
