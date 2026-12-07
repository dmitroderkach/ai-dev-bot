output "name_prefix" {
  description = "Prefix of every resource name (`<project_name>-<environment>`)."
  value       = local.name_prefix
}

output "dev_bot_webhook_url" {
  description = "Telegram webhook target (the Telegram setup sets it)."
  value       = aws_lambda_function_url.dev_bot.function_url
}

output "dev_worker_ecr_repository_url" {
  description = "ECR repository of the dev worker image (the fast lane runs the same image)."
  value       = aws_ecr_repository.dev_worker.repository_url
}

output "fast_lane_function_name" {
  description = "The fast lane Lambda."
  value       = aws_lambda_function.fast_lane.function_name
}

output "fast_lane_queue_url" {
  description = "The fast lane's FIFO queue."
  value       = aws_sqs_queue.fast_lane_inbox.id
}

output "state_bucket" {
  description = "The worker's state bucket."
  value       = aws_s3_bucket.dev_worker_state.bucket
}

output "lambda_deps_layer_arn" {
  description = "The Python dependencies layer (projects may reuse it for their own Lambdas)."
  value       = aws_lambda_layer_version.lambda_deps.arn
}

output "dev_ops_function_name" {
  description = "The dev-ops Lambda (gate requests)."
  value       = aws_lambda_function.dev_ops.function_name
}

output "oncall_schedule_function_name" {
  description = "The scheduler Lambda (workflow dispatch, App tokens for the update PR)."
  value       = aws_lambda_function.oncall_schedule.function_name
}

output "ci_role_arn" {
  description = "Role of the project's main-branch workflows on GitHub-hosted runners (the template's agent run, docs/ONCALL.md): the repository variable AWS_CI_ROLE_ARN, or the agent run's input aws-role-arn. Empty when ci_oidc_enabled is false."
  value       = var.ci_oidc_enabled ? aws_iam_role.ci[0].arn : ""
}

output "project_boundary_arn" {
  description = "The permissions boundary of the project's roles."
  value       = aws_iam_policy.project_boundary.arn
}

output "gate_boundary_arn" {
  description = "The permissions boundary of the gate's roles (dev_worker_ops.tf, aws_iam_policy.gate_boundary)."
  value       = aws_iam_policy.gate_boundary.arn
}
