# deploy/aws — the AWS side of a deployment (Terraform)

This directory describes one deployment on AWS: a small VPC, the app host and the sandbox host (EC2), the image registry
(ECR), the database replica bucket (Litestream), account mail (SES), voice (Transcribe), budgets and the audit trail.
Nothing in it names a particular account, region or domain: those are **your** values, kept in two files of your own
outside this directory.

## The two files you write

**`backend.hcl`** — where the Terraform state lives (an S3 bucket you create by hand once: private, versioned):

```hcl
bucket  = "<your state bucket>"
key     = "<a path in it>/terraform.tfstate"
region  = "<the bucket's region>"
profile = "<your AWS CLI profile>"
```

**`terraform.tfvars`** — the variables that have no default (`variables.tf`):

| Variable | What it is |
|---|---|
| `region` | the AWS region everything is created in |
| `profile` | the AWS CLI profile Terraform runs with |
| `account_id` | the 12-digit account id (the provider refuses any other account; bucket names end in it) |
| `project_tag` | value of the `Project` tag on every resource |
| `mail_domain` | the domain account mail is sent from (sender `noreply@<domain>`, MAIL FROM `mail.<domain>`) |
| `alert_email` | where the budget alerts go |
| `budget_monthly_usd` | the monthly spend ceiling of the budget alerts, in USD |
| `budget_daily_usd` | the spend ceiling for one day, in USD |

Every other variable has a default (instance sizes, volume size, the switches of the sandbox
host, Cloudflare's published proxy ranges); override one in the same file when you need to. No secret goes in either
file: Terraform makes the service keys itself and writes them to SSM parameters under `/mam/`.

Keep both files out of the public tree. The maintainers' own are in the private overlay, `site/sites/<site>/`.

## Running it

```
cd deploy/aws
terraform init -backend-config=<path>/backend.hcl          # once per clone
terraform plan  -var-file=<path>/terraform.tfvars
terraform apply -var-file=<path>/terraform.tfvars
```

`terraform output` needs neither file once the clone is initialised. `terraform init -reconfigure -backend-config=…`
re-reads the backend file without moving state; never answer yes to a state migration question unless you mean to move it.
Commit `.terraform.lock.hcl`; never commit `.terraform/`, state or a plan file.

## How far this recipe goes

- **It is one deployment's recipe.** It names no account, region, domain or address, but the variable defaults are the shape of the
  deployment it was written for: an app host (`app_instance_type`, default `t3a.small`), a sandbox host (`sandbox_host_enabled`
  true, `t3a.large`), the members' homes on the sandbox host (`homes_on_sandbox_host` true). It has been applied to that one account only. Read every default in `variables.tf` and `sandbox_host.tf` before a
  first `apply`.
- **Without the sandbox host**, set BOTH `sandbox_host_enabled = false` and `homes_on_sandbox_host = false`: the homes attachment
  names the sandbox host's instance, so the first without the second fails the plan.
- **A first apply with the defaults** attaches the homes volume to the sandbox host, while the app host's first-boot script still
  waits two minutes for that disk before it goes on (`app.tf`, `user_data`). It was not written for that order and has not been
  run that way: check the app host's cloud-init log after the first boot.
- **The state holds secrets.** The site's own secrets are SSM parameters you set with the CLI, but the IAM access keys and the SMTP
  password that `ses.tf`, `transcribe.tf` and `sandbox_host.tf` create are written to the Terraform state. The state bucket must be
  private and encrypted, and a copy of the state is a secret.

## Further workspace hosts (`sandbox_pool.tf`; written and validated, NOT yet applied anywhere)

`docs/design/autoscale.md` is the design. With `sandbox_pool_slots` empty (the default) nothing of this file exists. A slot is the
prepared place of one further host; `host = true` makes the host in it:

```
sandbox_pool_slots = {
  b = { net = "10.200", private_ip = "<a free address of the first public subnet>", host = true }
}
```

- `net` is that host's own slice of the workspace address range (two octets; a /19 of it is routed to the slot). It must not be the
  first host's `sandbox_host_net`, the VPC's range, the app host's Docker range or a Docker default pool.
- Per slot: a network interface, an Elastic IP (the workspaces' way out; billed by the hour while no running instance holds it) and a
  route. Per host: an instance of `sandbox_host_instance_type` from the launch template `mam-sandbox-pool`, a 30 GiB root disk and a
  homes disk of `sandbox_pool_homes_gb`, formatted XFS with the label `mam-homes` at the first boot. Both disks end with the instance.
- The power key (`mam-sandbox-power`) may start and stop every instance that carries the tag `mam-pool`.
- After the apply: `dev/sandbox-pool-deploy.sh` (it runs `dev/sandbox-host-deploy.sh` for each hand-made host; the docker proxies' one
  server certificate is made again so that it names every host, the CA stays), then the `node server/cli.js hosts add ...` line it
  prints, on the app host. `dev/app-deploy.sh` runs the pool deploy at every deploy from then on.
- `sandbox_pool_app_creates` (default off) would let the app launch hosts itself. Leave it off: a machine launched that way has no
  proxy stack and no certificate (`docs/design/autoscale.md`, "A host made by hand").
- `ssm_prefix` (default `/mam/`) is the parameter subtree Terraform writes the service keys to; it must be the `MAM_SSM_PREFIX` of
  the deploy scripts.

## Files

`versions.tf` (providers + the partial backend), `providers.tf`, `variables.tf`, then one file per concern: `budget.tf`,
`network.tf` (VPC + public subnets), `ses.tf` (account mail), `members_mail.tf` (the members' mail identity, its own
configuration set and SNS bounce/complaint topic: every resource is count 0 until `members_mail_domain` is set; with
`members_feedback_url` it also subscribes the app's `/api/bp/v1/ses/feedback`; the topic ARN goes to the app as
`MAM_MAIL_FEEDBACK_TOPIC`), `ecr.tf` (the registry: `mam-app` + `mam-sandbox`, pushed by `deploy/build.sh`), `app.tf`
(the app host: instance role, Cloudflare-only security group, XFS homes volume, snapshots, Litestream bucket; everything
billed is gated by `app_enabled`), `sandbox_host.tf` (the machine the member workspaces run on, `docs/design/sandbox-host.md`),
`sandbox_pool.tf` (further workspace hosts, below), `transcribe.tf`, `audit.tf` (CloudTrail, GuardDuty, flow logs). Member sandboxes are Docker containers on the sandbox
host (`docs/design/portable-runtime.md`): no per-member AWS resources. `host-updates.sh` sets up automatic security updates on
a host. The app itself is deployed with `deploy/compose`.

DNS is not managed here: publish the records of `terraform output ses_dns_records` (and `members_mail_dns_records`) at
your DNS provider as DNS-only entries, and point the app's name at `app_public_dns`.
