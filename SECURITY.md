# Security

## Reporting a vulnerability

Report it privately, through a GitHub security advisory on this repository: the repository's **Security** tab, then
**Report a vulnerability**. Please do not open a public issue for it, and do not include details in a pull request.

Say what you found, where (file, route or setting), how to reproduce it, and what somebody could do with it. A proof of concept
against your own install is welcome. Do not test against an install that is not yours, and do not read or change data of other
people.

You get an answer in the advisory. A fix is published with the advisory once it is released; you are credited there unless you ask
not to be.

## What is in scope

The code of this repository: the Node service (`server/`), the page (`journal-app/`), the workspace image and its tools
(`sandbox/`), the computer agent (`connect/`) and the deploy recipes (`deploy/`).

Not in scope here: Claude Code and the other software an image build downloads (`NOTICE.md` lists it; report those to their
publishers), and the configuration of one particular install.

## What an operator should know

- A member's workspace is a Docker container on a shared kernel. The app drops its capabilities, keeps the Docker socket away from
  it and filters its network (`docs/self-host.md`); it is not a virtual machine. Give accounts to people you would give a shell.
- **Sessions run without permission prompts.** Every terminal and every scheduled prompt starts Claude Code with
  `--permission-mode bypassPermissions` (`sandbox/bin/claw-attach`, `sandbox/bin/mam-ops`); the workspace's
  `~/.claude/settings.json` (`sandbox/claude/settings.json`) answers the warning about that mode, and
  `sandbox/bin/mam-refresh-home` marks Claude Code's first-run screens as done. So whatever a session is told to do, by the
  member or by text it reads (a web page, a mail, a file of a cloned repository), it does without asking: inside the workspace it
  can read, change and delete every file, run any command and reach whatever the workspace's network reaches. The container
  is the only boundary. Nothing outside it should be reachable from it that the member may not have: keep the network filter on,
  mount no host directory you would not hand to the member, and think twice before giving a workspace LAN access
  (`lan_access`) or network shares (`MAM_SANDBOX_SHARES`). There is no setting for the permission mode today.
- Workspaces talk to third parties by default: the web search server of `MAM_PARALLEL_URL` (off with `off`) and the public
  sources of `mam-lookup` (`docs/self-host.md`, section 11).
- Two-step sign-in is required for every account by default. Leave it on.
- Plain http is served on `localhost` only; anything else needs https (`docs/self-host.md`, section 8).
- The Terraform state of `deploy/aws/` holds generated access keys: keep it private and encrypted (`deploy/aws/README.md`).
