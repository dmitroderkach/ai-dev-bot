# CodeBuild takes a buildspec of at most 25600 characters (UpdateProject: "Max buildspec length is 25600"); a longer one
# fails the owner's local apply halfway. Every project of the module stays well under it: the gate's files come from the
# gate bundle (dev_worker_ops.tf, local.gate_bundle_fetch), never embedded. Offline: the AWS provider is mocked, the
# archive provider builds the real zips. Run: terraform -chdir=modules/stack init -backend=false && terraform -chdir=modules/stack test

mock_provider "aws" {
  # Lists the module indexes (a mock list is empty)
  override_data {
    target = data.aws_availability_zones.available
    values = { names = ["eu-central-1a"] }
  }
  # The ops bucket's name goes into the buildspecs (the gate bundle's location): known while planning
  override_resource {
    target          = aws_s3_bucket.dev_ops
    override_during = plan
    values = {
      id     = "example-project-prod-dev-ops-123456789012"
      bucket = "example-project-prod-dev-ops-123456789012"
      arn    = "arn:aws:s3:::example-project-prod-dev-ops-123456789012"
    }
  }
}

variables {
  project_name              = "example-project"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "example-owner"
  github_repo               = "example-project"
  dev_worker_git_user_name  = "Example Owner"
  dev_worker_git_user_email = "12345+example-owner@users.noreply.github.com"
  oncall_enabled            = false
  # The longest form of the template-built buildspecs (image-publish, telegram-setup), and template-apply
  template_repository     = "example-owner/ai-dev-bot"
  template_update_enabled = true
}

run "buildspecs_fit_codebuild" {
  command = plan

  # 25600 is CodeBuild's limit; 12000 keeps room for the buildspecs to grow
  assert {
    condition     = alltrue([for project in [aws_codebuild_project.tf_plan, aws_codebuild_project.tf_apply, aws_codebuild_project.image_publish, aws_codebuild_project.telegram_setup, aws_codebuild_project.github_gate, aws_codebuild_project.template_apply[0]] : length(project.source[0].buildspec) < 12000])
    error_message = "A buildspec is 12000 characters or longer (CodeBuild's limit: 25600): ${jsonencode({ for name, project in { tf_plan = aws_codebuild_project.tf_plan, tf_apply = aws_codebuild_project.tf_apply, image_publish = aws_codebuild_project.image_publish, telegram_setup = aws_codebuild_project.telegram_setup, github_gate = aws_codebuild_project.github_gate, template_apply = aws_codebuild_project.template_apply[0] } : name => length(project.source[0].buildspec) })}"
  }

  # The gate's builds take its files from the bundle under the key of its sha256 and check that sha256 before unzipping
  # (the commands as CodeBuild reads them: yamlencode folds long lines)
  assert {
    condition     = alltrue([for project in [aws_codebuild_project.tf_plan, aws_codebuild_project.tf_apply, aws_codebuild_project.image_publish, aws_codebuild_project.telegram_setup, aws_codebuild_project.github_gate, aws_codebuild_project.template_apply[0]] : strcontains(join("\n", flatten([for phase in values(yamldecode(project.source[0].buildspec).phases) : try(phase.commands, [])])), "/gate-bundle/${data.archive_file.gate_bundle.output_sha256}.zip' /tmp/gate-bundle.zip && echo '${data.archive_file.gate_bundle.output_sha256}  /tmp/gate-bundle.zip' | sha256sum -c --quiet - && unzip")])
    error_message = "A gate build does not fetch and check the gate bundle"
  }

  assert {
    condition     = aws_s3_object.gate_bundle.key == "gate-bundle/${data.archive_file.gate_bundle.output_sha256}.zip"
    error_message = "The gate bundle is not stored under the key of its sha256"
  }
}

# The template's own form (template_repository empty: the worker built from this repository): the candidate builds
# exist (candidate.tf, image-build) and fit too; no template-apply there
run "the_candidate_buildspecs_fit_codebuild" {
  command = plan
  variables {
    template_repository     = ""
    template_update_enabled = false
  }

  assert {
    condition     = length(aws_codebuild_project.image_build) == 1 && length(aws_codebuild_project.image_candidate) == 1 && alltrue([for project in concat(aws_codebuild_project.image_build, aws_codebuild_project.image_candidate) : length(project.source[0].buildspec) < 12000])
    error_message = "A candidate build is missing, or its buildspec is 12000 characters or longer"
  }

  assert {
    condition     = strcontains(join("\n", flatten([for phase in values(yamldecode(aws_codebuild_project.image_candidate[0].source[0].buildspec).phases) : try(phase.commands, [])])), "/gate-bundle/${data.archive_file.gate_bundle.output_sha256}.zip' /tmp/gate-bundle.zip && echo '${data.archive_file.gate_bundle.output_sha256}  /tmp/gate-bundle.zip' | sha256sum -c --quiet - && unzip")
    error_message = "image-candidate does not fetch and check the gate bundle"
  }
}
