terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Remote state: a versioned private bucket, created by hand once. The bucket, key, region and CLI profile are NOT here: they
  # come from a backend file of your own (`terraform init -backend-config=<your backend.hcl>`, see README.md).
  # S3-native locking (use_lockfile) — no DynamoDB table needed on Terraform >= 1.10.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
