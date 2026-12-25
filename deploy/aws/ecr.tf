# The member sandbox image (sandbox/Dockerfile), pushed by deploy/build.sh; the app host pulls it (MAM_SANDBOX_IMAGE).
resource "aws_ecr_repository" "sandbox" {
  name                 = "mam-sandbox"
  force_delete         = true
  image_tag_mutability = "MUTABLE" # :latest moves with each build

  image_scanning_configuration {
    scan_on_push = true
  }
}

# Keep the last 10 images; untagged layers go after a day.
resource "aws_ecr_lifecycle_policy" "sandbox" {
  repository = aws_ecr_repository.sandbox.name
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "expire untagged after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "keep last 10 tagged"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
        action       = { type = "expire" }
      }
    ]
  })
}

output "sandbox_image" {
  value = "${aws_ecr_repository.sandbox.repository_url}:latest"
}

# One repository per image variant of the tools registry (server/lib/tools.json `variant`): deploy/build.sh pushes
# mam-sandbox-<variant> beside the base image, so a new variant gets its repository on the next apply.
locals {
  sandbox_variants = toset(compact([for t in values(jsondecode(file("${path.module}/../../server/lib/tools.json"))) : try(t.variant, "")]))
}

resource "aws_ecr_repository" "sandbox_variant" {
  for_each             = local.sandbox_variants
  name                 = "mam-sandbox-${each.key}"
  force_delete         = true
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "sandbox_variant" {
  for_each   = aws_ecr_repository.sandbox_variant
  repository = each.value.name
  policy     = aws_ecr_lifecycle_policy.sandbox.policy
}
