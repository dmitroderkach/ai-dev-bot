"""The gate's chat texts: one catalogue per chat language (a dict, one entry per phrase), English the default.

Used by the gate's Lambdas (dev_bot.py, dev_ops.py, oncall_schedule.py, gate_common.py; packaged into each zip next to
the handler) and by the gate's CodeBuild scripts (gate/report.py, gate/template_apply.py, codebuild/github_gate.py and
the buildspecs' result lines, which run this file as a command: `python3 gate_messages.py <key> name=value …`; in the
gate bundle, next to them).

The language is the owner's `/language` setting: `shared.language` of the worker's state/settings.json (written by
both lanes, scripts/dev-worker/src/utils/Settings.ts, the codes of src/constants/i18n.ts). The Lambdas read that file
themselves (settings_language); a CodeBuild project gets it from whoever starts it, as the environment variable
GATE_LANGUAGE (environment_language). Anything but a known language reads as the default.

The languages are the keys of MESSAGES, the only list of them here: adding a language is its catalogue dict and its
entry in MESSAGES (the same code as its entry in scripts/dev-worker/src/constants/i18n.ts); every check (the settings
file, GATE_LANGUAGE, dev-bot's control messages) reads it.

Placeholders are str.format fields ({name}); a literal brace is doubled. Every language has the same keys and the same
placeholders as the default one (tests/test_gate_messages.py).

Standard library only.
"""

import os
import string
import sys

DEFAULT_LANGUAGE = "en"
# The worker's settings file in its state bucket (scripts/dev-worker/src/utils/Settings.ts SETTINGS_KEY)
SETTINGS_KEY = "state/settings.json"
# A CodeBuild project's language, set by the Lambda that starts it (environmentVariablesOverride)
LANGUAGE_ENV = "GATE_LANGUAGE"

EN = {
    # ------------------------------------------------------------------ failure reasons (gate_common.owner_reason)
    # The same categories, in the same order, as scripts/dev-worker/src/utils/OwnerErrorText.ts
    "reason.timeout": "did not answer in time",
    "reason.network": "the connection broke",
    "reason.rate_limit": "too many requests, a limit",
    "reason.overloaded": "the service is overloaded",
    "reason.unavailable": "the service is temporarily unavailable",
    "reason.access_denied": "no access",
    "reason.not_found": "not found",
    "reason.disk_full": "out of disk space",
    "reason.context_full": "the context is full: compact it with /compact",
    "reason.unknown": "internal error",
    "reason.with_details": "{reason} (details in the logs)",
    # ------------------------------------------------------------------ ECS failures (dev_bot.ecs_reason)
    "ecs.no_capacity": "AWS has no free capacity right now, try again a bit later",
    "ecs.spot": "AWS took back the capacity the worker ran on",
    "ecs.secrets": "the worker could not read its secrets",
    "ecs.image_pull": "the worker's image could not be downloaded",
    "ecs.out_of_memory": "the worker ran out of memory",
    "ecs.task_setup": "AWS could not prepare the task to start",
    "ecs.down_timeout": "after /down the worker did not finish on its own in time and was stopped",
    "ecs.stopped_by_user": "the task was stopped by hand outside the bot",
    "ecs.scheduler": "the ECS scheduler stopped the task",
    "ecs.maintenance": "AWS stopped the task for maintenance",
    "ecs.start_failed": "the task could not start",
    "ecs.process_failed": "the worker's process exited with an error",
    # ------------------------------------------------------------------ dev-bot: the worker
    "up.running": "🛠 The worker is already running",
    "up.starting_already": "🛠 The worker is already starting",
    "up.previous_stopping": "🛠 The previous worker is still shutting down: I will start a new one as soon as it stops",
    "up.starting": "🛠 Starting the worker…",
    "down.not_running": "😴 The worker is not running anyway",
    "down.stopping": "😴 Stopping the worker, saving the context…",
    "worker.start_failed": "🔴 Could not start the worker: {reason}",
    "worker.previous_stopped_starting": "🛠 The previous worker has already stopped: starting a new one…",
    "worker.starting_new": "🛠 Starting a new worker…",
    "forward.previous_stopping": (
        "🛠 The previous worker is still shutting down: I will start a new one and pass the message on"
    ),
    "forward.starting": "🛠 The worker was not running: starting it, the message goes to it as soon as it is up",
    "forward.queued": "📥 Got it, passing it on as soon as the worker is up",
    "agents.no_worker": "🤖 The worker is not running: no subagents",
    "callback.no_worker": "The worker is not running: /up",
    # A message dev-bot cannot read: what it got (its type when known), then what it reads (dev_bot.READ_KINDS)
    "update.unsupported.named": "I do not support this type of message: {kind}.",
    "update.unsupported.other": "I do not support this type of message.",
    "update.supported": "I can read: {kinds}.",
    "update.kind.sticker": "a sticker",
    "update.kind.video_note": "a video note",
    "update.kind.video": "a video",
    "update.kind.animation": "a GIF",
    "update.kind.story": "a story",
    "update.kind.game": "a game",
    "update.kind.invoice": "an invoice",
    "update.kind.paid_media": "paid media",
    "update.kind.giveaway": "a giveaway",
    "update.read.text": "text",
    "update.read.caption": "captions of media",
    "update.read.rich_text": "formatted text",
    "update.read.photo": "photos",
    "update.read.voice": "voice messages",
    "update.read.audio": "audio",
    "update.read.file": "files",
    "update.read.checklist": "checklists",
    "update.read.poll": "polls",
    "update.read.place": "locations",
    "update.read.contact": "contacts",
    "update.read.dice": "dice",
    "start.help": (
        "Write here: the fast assistant answers ordinary questions and hands long tasks over to the worker. "
        "/up starts the worker, /down stops it; "
        "/mode — mode (bypass, auto, manual, plan), /model, /effort, /agents — subagents, /plans — saved plans, "
        "/compact — compact the context, /context — limits, /background — background tasks, /voice — voice, "
        "/timezone — time zone, /scheduled — scheduled tasks, /status — pin the status, /language — language."
    ),
    "stopped.previous": "😴 The previous worker has stopped",
    "stopped.worker": "😴 The worker has stopped",
    "stopped.no_reason": "ECS gave no reason",
    "stopped.exit_code": " (exit code {code})",
    "stopped.unexpected": "🔴 The worker stopped unexpectedly{code}: {reason}. Context of the last save: {saved}",
    "stopped.never_saved": "none",
    # ------------------------------------------------------------------ dev-bot: the worker on Hetzner (hetzner_worker.py)
    "hetzner.start_failed": (
        "🔴 The worker's server stopped before the worker started (its bootstrap failed: details in the worker's log "
        "group, stream hetzner/…/host). Context of the last save: {saved}"
    ),
    "hetzner.not_created": "🔴 The worker's server was never created: send the message again or /up",
    "hetzner.stopped_unexpected": (
        "🔴 The worker stopped unexpectedly: its server shut down without the worker's own stop. Context of the last "
        "save: {saved}"
    ),
    "hetzner.no_heartbeat": (
        "🔴 The worker stopped answering ({minutes} min without a heartbeat): its server was deleted. Context of the "
        "last save: {saved}"
    ),
    "hetzner.server_gone": (
        "🔴 The worker's server is gone (deleted outside the bot). Context of the last save: {saved}"
    ),
    "hetzner.unknown_server": "🔴 Deleted a worker server of no current run: {name}",
    "hetzner.waking": "🛠 Waking the worker on its server (still paid for this hour)…",
    "hetzner.restarting": (
        "🔴 The worker stopped unexpectedly: its server went off without the worker's stop. Starting it again on the "
        "same server (this hour is paid); messages wait for it. Context of the last save: {saved}"
    ),
    "hetzner.start_retry": (
        "🔴 The worker did not start on its server (details: the worker's log group, stream hetzner/…/host). Trying "
        "again on the same server; messages wait for it"
    ),
    "hetzner.no_heartbeat_restart": (
        "🔴 The worker stopped answering ({minutes} min without a heartbeat): restarting it on the same server. "
        "Context of the last save: {saved}"
    ),
    "hetzner.not_back": (
        "🔴 The worker did not come back on its server ({reason}). The server stays until {until} (this hour is "
        "paid): a message or /up before then tries again on it; after that the next message starts a new one"
    ),
    "hetzner.reason.stayed_off": "it stays off",
    "hetzner.reason.no_sign_of_life": "no sign of the worker {minutes} min after the last restart",
    "hetzner.retrying": "🛠 Trying the worker's start again on its server…",
    "hetzner.down_held": (
        "😴 Stopping the worker before it started: its server is powered off and stays until {time} (this hour is "
        "paid); a message or /up before then starts it again on it"
    ),
    "hetzner.stop_held": (
        "🔴 The worker did not finish its stop: its server is powered off and kept until {until} (this hour is paid). "
        "Context of the last save: {saved}"
    ),
    "hetzner.revoke_failed": (
        "🔴 The certificates of an ended worker run are not revoked yet ({count} tries: {reason}). dev-bot keeps "
        "trying; at the latest they expire on their own in {hours} h"
    ),
    "hetzner.down": (
        "😴 Stopping the worker, saving the context… Its server stays until {time} (an hour already paid): a message "
        "before then wakes it in seconds"
    ),
    "hetzner.parked_down": (
        "😴 The worker is asleep already; its server stays until {time} (an hour already paid), then it goes"
    ),
    "hetzner.max_run": (
        "😴 The worker has run {hours} h, the longest one run lasts: stopping it, saving the context. The next "
        "message starts a new one"
    ),
    "idle.warning": (
        "🟡 The worker has been up for {minutes} min since its last answer with no task in progress: a background task "
        "may be keeping it awake. Told the worker: it stops orphaned background tasks itself and goes to sleep. "
        "/background — have a look, /down — stop it"
    ),
    "handover.to_worker": "🛠 Handed over to the worker:",
    "handover.after_stop": "🛠 A long task: I will start the worker as soon as the previous one has stopped",
    "handover.starting": "🛠 A long task: starting the worker…",
    "handover.context": "Context:",
    "handover.untitled": "untitled",
    "scheduled.series": "⏰ 🔁 Recurring task{missed}: {text}",
    "scheduled.missed": " (missed occurrences: {count})",
    "scheduled.task": "⏰ Scheduled task: {text}",
    # ------------------------------------------------------------------ dev-bot: alarms (alarms.tf)
    "alarm.line": "{icon} Alarm: {description} ({state})",
    "alarm.state.alarm": "triggered",
    "alarm.state.ok": "cleared",
    "alarm.process_errors": "{process}: at least {threshold} failed external calls in {minutes} min",
    "alarm.process.worker": "the worker",
    "alarm.process.fast-lane": "the fast lane",
    "alarm.lambda.dev-bot": "dev-bot (the Telegram webhook, the gate's buttons, the schedule) fails or runs out of time",
    "alarm.lambda.dev-bot.hetzner": "dev-bot (the Telegram webhook, the gate's buttons, the schedule, the worker's Hetzner servers) fails or runs out of time, also when the Hetzner API fails (e.g. 503)",
    "alarm.lambda.dev-ops": "dev-ops (the worker's gate requests) fails or runs out of time",
    "alarm.lambda.fast-lane": "the fast lane fails or runs out of time",
    # ------------------------------------------------------------------ dev-bot: candidate mode (candidate.tf)
    "candidate.copying": (
        "▶️ Copying candidate {tag} into the protected repository and turning test mode on… The result will come here."
    ),
    "candidate.copying_while_running": (
        "▶️ Copying candidate {tag} into the protected repository and turning test mode on… The result will come here. "
        "The worker is running on :latest now: the next start is the candidate (to switch at once: /down, then /up)."
    ),
    "candidate.off_idle": "🧪 Test mode off (an hour without a worker): back to :latest, candidate {tag}",
    "candidate.off_down": "🧪 Test mode off: the next /up is :latest again (candidate {tag})",
    "candidate.stays": "🧪 Test mode stays: the next /up starts candidate {tag}",
    "candidate.check_failed": "🔴 Could not check the candidate image: {reason}",
    "candidate.image_changed": (
        "🔴 The candidate image changed after ✅ ({current} instead of {approved}): test mode is off, the worker is not "
        "started. Ask for a new dev-ops test request."
    ),
    "candidate.image_missing": "none",
    "candidate.starting": "🧪 The worker is starting from candidate {tag}",
    # ------------------------------------------------------------------ dev-bot: the gate's buttons
    "gate.not_found": "Request not found",
    "gate.mismatch": "The message does not match the request: nothing started",
    "gate.expired": "The request has expired (over an hour): ask the worker for a new one",
    "gate.decided": "Already decided",
    "gate.rejected": "Rejected",
    "gate.rejected_reply": "🚫 Rejected",
    "gate.start_failed": "Could not start",
    "gate.busy": "Another gate action is running",
    "gate.busy_reply": "⏳ Another gate action is still running (they run one at a time), nothing was started: ask the worker for this request again in a minute.",
    "gate.start_failed_reply": "🔴 Could not start: {reason}",
    "gate.started": "Started",
    "gate.running": "▶️ {what}… The result will come here (CodeBuild {build})",
    "gate.what.tf": "Applying the plan",
    "gate.what.image": "Building and publishing {image}:latest",
    "gate.what.telegram": "Setting the bot up",
    "gate.what.merge": "Merging PR #{pr}",
    "gate.what.release": "Creating the tag v{version} and publishing the release",
    "gate.what.other": "Starting",
    "gate.reject_button": "🚫 Reject",
    # ------------------------------------------------------------------ dev-ops: the owner's requests
    "ops.image.runner": "The runner runs all of CI: new jobs will run on it.",
    "ops.image.dev-worker": "The worker takes it on the next /up.",
    "ops.build.busy": "An image build is already running (one at a time): try again in a few minutes.",
    "ops.candidates.off": (
        "Candidate images are off in this project: its worker comes from the template's releases, and candidates are "
        "built and tested in the template itself."
    ),
    "ops.checks.none": "none",
    "ops.checks.pending": "still running: {names}",
    "ops.checks.failed": "failed: {names}",
    "ops.checks.green": "green ({count})",
    "ops.checks.absent": "no CI checks (none ran on this commit or its PR)",
    "ops.checks.via_pr": "{checks} on PR #{number}",
    "ops.checks.untested": "none of its own, and PR #{number} was merged behind main, so its checks did not test this commit",
    "ops.merge.request": (
        "🔀 Merge PR #{number} into main (squash)?\n«{title}»\n\n"
        "Commit {sha}, files: {files}, +{additions}/−{deletions}; checks: {checks}.\n"
        "{sensitive}"
        "\nDiff: {url}\n"
        "github-gate merges only this commit: if anything is pushed to the branch, the merge does not happen. "
        "The button is valid for an hour."
    ),
    "ops.merge.sensitive": "⚠️ Sensitive paths:\n{paths}\n",
    "ops.merge.button": "✅ Merge",
    "ops.release.request": (
        "🚀 Release {tag} from main@{sha}?\n«{subject}»\nChecks: {checks}.\n\n{notes}\n\n"
        "github-gate creates the tag on this commit; then the project's release workflows (if any) run. "
        "The button is valid for an hour."
    ),
    "ops.release.no_notes": "(CHANGELOG.md has no section for this version)",
    "ops.release.button": "✅ Release",
    "ops.telegram.request": (
        "🤖 Set the Telegram bot up from main@{sha}?\n«{subject}»\nChecks: {checks}.\n\n"
        "Webhook to dev-bot (the webhook secret stays), the command menu:\n{commands}\n\n"
        "Runs CodeBuild telegram-setup from this commit. The button is valid for an hour."
    ),
    "ops.telegram.menu_unreadable": "(could not read the menu from botCommands.ts)",
    "ops.telegram.button": "✅ Set up",
    "ops.publish.request": (
        "🐳 Publish the image {image}:latest from main@{sha}?\n«{subject}»\nChecks: {checks}.\n\n"
        "{effect} CodeBuild builds it from this commit. The button is valid for an hour."
    ),
    "ops.publish.button": "✅ Publish",
    "ops.test.request": (
        "🧪 Try the worker and the fast lane on candidate {tag}?\n"
        "Commit {sha} «{subject}», checks: {checks}.\n"
        "Image {digest}…, built {pushed}.\n\n"
        "After ✅: /up starts the worker from this image, the fast lane answers from it too, the status shows 🧪. "
        "It turns off on /down or after an hour without /up; then :latest again. The button is valid for an hour."
    ),
    "ops.test.button": "✅ Test",
    # ------------------------------------------------------------------ dev-ops: the template update request
    "ops.template.request": (
        "🧩 Update the platform: {template} {current} → {version}?\nPR #{number}: {url}\n"
        "What changes: {changes}.\n{steps}\nChecks: {checks}.\n\n"
        "On ✅ template-apply checks the PR again, merges it and does the rest by itself (the apply, then the steps "
        "above that run); then one message with the result. The button is valid for an hour."
    ),
    "ops.template.part.infrastructure": "the infrastructure",
    "ops.template.part.gate": "the gate",
    "ops.template.part.gate_unknown": "perhaps the gate (the versions could not be compared)",
    "ops.template.step.image": "New worker image: {answer}",
    "ops.template.step.telegram": "Bot setup (webhook, menu): {answer}",
    "ops.template.step.yes": "yes, {why}",
    "ops.template.step.no": "no, unchanged since {tag}",
    "ops.template.button": "✅ Update",
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.red": (
        "🔴 Template {version}, {pr}: checks failed on {sha} ({names}). "
        "No update request until they are green: {url}/checks"
    ),
    "update.rc.moved": (
        "the pre-release tag {version} was moved in the template to another commit ({recorded} → {sha}) after the "
        "checks"
    ),
    "update.rc.off_main": "the pre-release tag {version} points to commit {sha}, which is not on the template's main",
    "update.rc.restore": " If the tag is moved back to {recorded}, I will continue on my own.",
    "update.rc.open": "You can close the PR without merging: the update continues with the next release.{restore}",
    "update.rc.stopped": "⛔ Template {version}: {what}. I stopped the update and send no more requests. {todo}",
    "update.failed": "⚠️ Template {version}: could not send {label}: {reason}. I will try again on my own.",
    "update.label.request": "the update request for PR #{number}",
    # The follow-ups of an apply that did not publish (oncall_schedule.py, Followups)
    "update.label.telegram": "the bot setup request",
    "update.label.image": "the worker image publish request",
    # ------------------------------------------------------------------ template-apply (gate/template_apply.py)
    "template.done": "✅ Platform updated to {version} (from {current}, PR #{number}):",
    "template.done.applied": "• the infrastructure applied: {summary}",
    "template.done.gate": " (the gate included)",
    "template.done.image": (
        "• the new worker image published ({why}): the fast lane runs it already, the worker from its next start"
    ),
    "template.done.telegram": "• the bot set up again, webhook and command menu ({why})",
    "template.done.image_current": "• the worker image: unchanged since {tag}",
    "template.done.telegram_current": "• the bot setup: unchanged since {tag}",
    # Why a step runs (template_pins.published_steps): what it last ran from, by its record in the ops bucket
    "template.why.image": "changed since it was last published from {tag}",
    "template.why.telegram": "changed since the bot was last set up from {tag}",
    "template.why.unreadable": "the changes since {tag} could not be compared",
    "template.why.none": "no record of an earlier run",
    "template.no_changes": "no resource changes",
    "template.checks_none": "no check runs",
    "template.stopped": (
        "🔴 Platform update {current} → {version} (PR #{number}) stopped before the merge: {cause}. Nothing was "
        "merged or applied. Log: {log}"
    ),
    "template.not_applied": (
        "🔴 Platform update to {version}: PR #{number} is merged, but the infrastructure is not applied: {cause}. "
        "Log: {log}\nApply it locally from the root of the project repository:\n{commands}\nAfter the local apply I ask "
        "for the rest myself where it is needed: the bot setup, then the worker image publish, one request at a time."
    ),
    "template.partly": (
        "🟡 Platform updated to {version} (PR #{number} merged, the infrastructure applied), but {cause}. Log: {log}"
    ),
    "template.cause.input": "the request's data is not valid",
    "template.cause.not_update": "the PR is not a pure template pin bump on top of main any more (details in the log)",
    "template.cause.empty": "the PR changes no files: main already has its pins (close the PR without merging)",
    "template.cause.moved": "the PR changed after the request ({head} instead of {sha})",
    "template.cause.version": "the PR moves to {found}, not to the approved {version}",
    "template.cause.tag_moved": "the template's tag {version} now points to {now}, not to the approved {tag}",
    "template.cause.tag_off_main": "the template's tag {version} ({tag}) is not on the template's main",
    "template.cause.checks": "the PR's checks are not green ({names})",
    "template.cause.not_clean": (
        "main has changes that are not applied ({count}: {addresses}): apply them first (dev-ops plan), then ask the "
        "worker for the update request again (dev-ops update)"
    ),
    "template.cause.step": "{step} failed:\n{tail}",
    "template.cause.module": (
        "the module terraform fetched is not the template at the approved tag ({source} at {commit}, the tag: {tag})"
    ),
    "template.cause.merge_failed": "github-gate did not merge it ({status}, its log: {log})",
    "template.cause.merge_refused": "github-gate did not merge it: “{reason}” (its log: {log})",
    "template.cause.main_moved": "main is {main}, not exactly the merge {merged} on top of the main that was planned",
    "template.cause.outside": "the plan changes resources outside {module}: {addresses}",
    "template.cause.boundary": (
        "the plan changes the permissions boundaries or which boundary a role is under ({addresses}), which only a local "
        "apply may change"
    ),
    "template.cause.publish_failed": (
        "the image was not published ({status}, its log: {log}): ask the worker for dev-ops publish dev-worker"
    ),
    "template.cause.image_apply_failed": (
        "the fast lane was not moved to the new image ({detail}): ask the worker for dev-ops plan"
    ),
    "template.cause.telegram_failed": (
        "the bot was not set up again ({status}, its log: {log}): ask the worker for dev-ops telegram"
    ),
    "template.cause.github": "GitHub could not be read ({status})",
    "template.cause.unexpected": "an unexpected error",
    # ------------------------------------------------------------------ tf-plan / tf-apply (gate/report.py)
    "plan.head": "🏗 Terraform plan: main@{sha}\n«{subject}»",
    "plan.no_changes": "✅ No changes: AWS matches main.",
    "plan.replace": "replace",
    "plan.replace_paths": "replace: {paths}",
    "plan.outputs_only": "Only outputs change: {outputs}",
    "plan.rest_in_file": "… (the rest is in the file)",
    "plan.file_caption": "The full plan of main@{sha}",
    "plan.gate": (
        "🔒 Touches protected resources (the worker's gate): {addresses}. No Apply button: your local apply is needed "
        "from the root of the project repository:\n{commands}"
    ),
    "plan.unbounded": (
        "⛔ Roles without the permissions boundary: {addresses}. tf-apply neither creates nor changes such roles: they "
        "need permissions_boundary = aws_iam_policy.project_boundary.arn."
    ),
    "plan.apply_button": "✅ Apply",
    "plan.footer": "The full plan is in the file above. The button is valid for an hour.",
    "plan.failed": "🔴 Terraform plan of main@{sha} failed:\n\n{tail}",
    "apply.done": "✅ Apply of main@{sha} done: {summary}",
    "apply.failed": "🔴 Apply of main@{sha} failed (exit {code}):\n\n{tail}",
    # ------------------------------------------------------------------ github-gate (codebuild/github_gate.py)
    "github.token_failed": "🔴 github-gate: no App token ({status}: {message})",
    "github.unknown_action": "🔴 github-gate: unknown action {action}",
    "github.no_output": "🔴 github-gate ({action}) did not finish: see CloudWatch {log_group}",
    "github.no_answer": "no answer",
    "github.pr_unreadable": "🔴 Could not read PR #{number} ({status}), not merging: ask again",
    "github.pr_not_open": "🔴 PR #{number}: not open (closed), not merging",
    "github.pr_already_merged": "🔴 PR #{number}: not open (already merged), not merging",
    "github.pr_not_main": "🔴 PR #{number}: not into main or from a fork, not merging",
    "github.pr_moved": "🔴 PR #{number}: pushed to after the request ({head} ≠ {sha}), not merging",
    "github.pr_checks": "🔴 PR #{number}: checks are not green ({names}), not merging",
    "github.checks_none": "none",
    "github.merged": "✅ PR #{number} merged into main (squash {sha}): «{title}»",
    "github.merged_anyway": (
        "✅ PR #{number} merged into main ({sha}): the merge call failed ({status}), but main has exactly the "
        "approved content «{title}»"
    ),
    "github.merged_anyway_open": "; the PR stayed open: close it by hand",
    "github.merge_failed": "🔴 PR #{number}: GitHub did not merge ({status}: {message})",
    "github.release_bad_input": "🔴 Release: wrong version or commit",
    "github.release_tag_exists": "🔴 Release: the tag v{version} already exists",
    "github.release_not_main": "🔴 Release: commit {sha} is not on main",
    "github.release_unreadable": (
        "🔴 Release v{version}: could not read {what} from GitHub ({status}), not releasing: ask again"
    ),
    "github.release_version_mismatch": "🔴 Release: package.json of commit {sha} has version {found}, not {version}",
    "github.release_tag_failed": "🔴 Release: the tag v{version} was not created ({status}: {message})",
    "github.release_tagged": "✅ Release v{version}: the tag created on main@{sha}",
    "github.release_waiting": "The tag v{version} created on main@{sha}, waiting for release.yml",
    "github.release_wrong_author": "🔴 Release v{version}: it was not created by release.yml ({login})",
    "github.release_no_asset": "🔴 Release v{version}: no {asset} from release.yml",
    "github.release_timeout": "🔴 Release v{version}: release.yml did not publish the release within {minutes} min",
    "github.release_wrong_version": "🔴 Release v{version}: {asset} of the release has another @version",
    "github.release_no_attestation": (
        "🔴 Release v{version}: {asset} has no attestation of release.yml from the tag ({detail}), not publishing"
    ),
    "github.branch_failed": "🔴 The branch {branch} was not created ({status}: {message})",
    "github.asset_unreadable": (
        "🔴 Release v{version}: the tag is created, but {what} could not be read ({status}): {asset} is not published "
        "to the branch {branch}"
    ),
    "github.asset_failed": "🔴 {asset} v{version} was not written to the branch {branch} ({status}: {message})",
    "github.released": (
        "✅ Release v{version} published: the tag on main@{sha}, release.yml built the release, {asset} is in the "
        "branch {branch} ({url}); clients that read the file from this branch update from there"
    ),
    # ------------------------------------------------------------------ the other builds' result lines (buildspecs)
    "publish.done": "✅ Image {image}:latest published from main@{ref}",
    "publish.failed": "🔴 Publishing {image}:latest from main@{ref} failed, log: {build}",
    "publish.plan_refused": (
        "🟡 No plan request after the publish (it moves the fast lane to the new image): {reason}. "
        "The worker asks for it with dev-ops plan once main's checks are green."
    ),
    "telegram.done": "✅ The Telegram bot is set up from main@{ref}:",
    "telegram.failed": "🔴 Setting the Telegram bot up from main@{ref} failed:",
    "candidate.on": (
        "🧪 Test mode: candidate {tag} ({digest}…). The fast lane is on it already; /up starts the worker from it, "
        "/down turns it off (or an hour without a worker)."
    ),
    "candidate.failed": "🔴 Test mode was not turned on (candidate {tag}), log: {build}",
}

UK = {
    # ------------------------------------------------------------------ failure reasons (gate_common.owner_reason)
    "reason.timeout": "не відповіло вчасно",
    "reason.network": "обрив зв'язку",
    "reason.rate_limit": "забагато запитів, ліміт",
    "reason.overloaded": "сервіс перевантажений",
    "reason.unavailable": "сервіс тимчасово недоступний",
    "reason.access_denied": "немає доступу",
    "reason.not_found": "не знайдено",
    "reason.disk_full": "закінчилось місце на диску",
    "reason.context_full": "контекст переповнений: стисни його через /compact",
    "reason.unknown": "внутрішня помилка",
    "reason.with_details": "{reason} (деталі в логах)",
    # ------------------------------------------------------------------ ECS failures (dev_bot.ecs_reason)
    "ecs.no_capacity": "в AWS зараз немає вільних потужностей, спробуй трохи пізніше",
    "ecs.spot": "AWS забрав потужність, на якій працював воркер",
    "ecs.secrets": "воркер не зміг прочитати свої секрети",
    "ecs.image_pull": "не вдалося завантажити образ воркера",
    "ecs.out_of_memory": "воркеру забракло пам'яті",
    "ecs.task_setup": "AWS не зміг підготувати таск до старту",
    "ecs.down_timeout": "після /down воркер не встиг завершитися сам і був зупинений",
    "ecs.stopped_by_user": "таск зупинили вручну поза ботом",
    "ecs.scheduler": "таск зупинив планувальник ECS",
    "ecs.maintenance": "AWS зупинив таск на технічне обслуговування",
    "ecs.start_failed": "таск не зміг стартувати",
    "ecs.process_failed": "процес воркера завершився з помилкою",
    # ------------------------------------------------------------------ dev-bot: the worker
    "up.running": "🛠 Робочий воркер уже працює",
    "up.starting_already": "🛠 Робочий воркер уже піднімається",
    "up.previous_stopping": "🛠 Попередній робочий воркер ще вимикається: підніму новий, щойно він зупиниться",
    "up.starting": "🛠 Піднімаю робочий воркер…",
    "down.not_running": "😴 Робочий воркер і так не запущений",
    "down.stopping": "😴 Зупиняю робочий воркер, зберігаю контекст…",
    "worker.start_failed": "🔴 Не вдалося підняти робочий воркер: {reason}",
    "worker.previous_stopped_starting": "🛠 Попередній робочий воркер уже зупинився: піднімаю новий…",
    "worker.starting_new": "🛠 Піднімаю новий робочий воркер…",
    "forward.previous_stopping": "🛠 Попередній робочий воркер ще вимикається: підніму новий і передам повідомлення",
    "forward.starting": "🛠 Робочий воркер не був запущений: піднімаю, передам повідомлення, щойно підніметься",
    "forward.queued": "📥 Отримав, передам, щойно підніметься",
    "agents.no_worker": "🤖 Робочий воркер не запущений: субагентів немає",
    "callback.no_worker": "Робочий воркер не запущений: /up",
    "update.unsupported.named": "Такий тип повідомлень не підтримую: {kind}.",
    "update.unsupported.other": "Такий тип повідомлень не підтримую.",
    "update.supported": "Читаю: {kinds}.",
    "update.kind.sticker": "стікер",
    "update.kind.video_note": "відеоповідомлення",
    "update.kind.video": "відео",
    "update.kind.animation": "GIF",
    "update.kind.story": "історія",
    "update.kind.game": "гра",
    "update.kind.invoice": "рахунок",
    "update.kind.paid_media": "платний медіавміст",
    "update.kind.giveaway": "розіграш",
    "update.read.text": "текст",
    "update.read.caption": "підписи до медіа",
    "update.read.rich_text": "форматований текст",
    "update.read.photo": "фото",
    "update.read.voice": "голосові",
    "update.read.audio": "аудіо",
    "update.read.file": "файли",
    "update.read.checklist": "чеклісти",
    "update.read.poll": "опитування",
    "update.read.place": "локації",
    "update.read.contact": "контакти",
    "update.read.dice": "кубики",
    "start.help": (
        "Пиши сюди: на звичайні питання відповідає швидкий помічник, довгі задачі він передає робочому воркеру. "
        "/up — підняти робочий воркер, /down — зупинити його; "
        "/mode — режим (bypass, auto, manual, plan), /model, /effort, /agents — субагенти, /plans — збережені плани, "
        "/compact — стиснути контекст, /context — ліміти, /background — фонові задачі, /voice — голос, "
        "/timezone — таймзона, /scheduled — заплановані задачі, /status — закріпити статус, /language — мова."
    ),
    "stopped.previous": "😴 Попередній робочий воркер зупинено",
    "stopped.worker": "😴 Робочий воркер зупинено",
    "stopped.no_reason": "причину ECS не назвав",
    "stopped.exit_code": " (код виходу {code})",
    "stopped.unexpected": (
        "🔴 Робочий воркер несподівано зупинився{code}: {reason}. Контекст останнього збереження: {saved}"
    ),
    "stopped.never_saved": "немає",
    "hetzner.start_failed": (
        "🔴 Сервер робочого воркера зупинився ще до старту воркера (не вдалося його підготувати: подробиці в лог-групі "
        "воркера, потік hetzner/…/host). Контекст останнього збереження: {saved}"
    ),
    "hetzner.not_created": "🔴 Сервер робочого воркера так і не створився: надішли повідомлення ще раз або /up",
    "hetzner.stopped_unexpected": (
        "🔴 Робочий воркер несподівано зупинився: його сервер вимкнувся без зупинки самого воркера. Контекст "
        "останнього збереження: {saved}"
    ),
    "hetzner.no_heartbeat": (
        "🔴 Робочий воркер перестав відповідати ({minutes} хв без сигналу життя): його сервер видалено. Контекст "
        "останнього збереження: {saved}"
    ),
    "hetzner.server_gone": (
        "🔴 Сервера робочого воркера більше немає (його видалили поза ботом). Контекст останнього збереження: {saved}"
    ),
    "hetzner.unknown_server": "🔴 Видалив сервер воркера, що не належить поточному запуску: {name}",
    "hetzner.waking": "🛠 Будю робочий воркер на його сервері (цю годину вже оплачено)…",
    "hetzner.restarting": (
        "🔴 Робочий воркер несподівано зупинився: його сервер вимкнувся без зупинки воркера. Запускаю його знову на "
        "тому самому сервері (цю годину оплачено); повідомлення чекають на нього. Контекст останнього збереження: "
        "{saved}"
    ),
    "hetzner.start_retry": (
        "🔴 Робочий воркер не запустився на своєму сервері (подробиці: лог-група воркера, потік hetzner/…/host). "
        "Пробую ще раз на тому самому сервері; повідомлення чекають на нього"
    ),
    "hetzner.no_heartbeat_restart": (
        "🔴 Робочий воркер перестав відповідати ({minutes} хв без сигналу життя): перезапускаю його на тому самому "
        "сервері. Контекст останнього збереження: {saved}"
    ),
    "hetzner.not_back": (
        "🔴 Робочий воркер не повернувся на своєму сервері ({reason}). Сервер лишається до {until} (цю годину "
        "оплачено): повідомлення або /up до того часу спробує ще раз на ньому; після того наступне повідомлення "
        "підніме новий"
    ),
    "hetzner.reason.stayed_off": "сервер лишається вимкненим",
    "hetzner.reason.no_sign_of_life": "воркер не подав ознак життя за {minutes} хв після останнього перезапуску",
    "hetzner.retrying": "🛠 Пробую знову запустити робочий воркер на його сервері…",
    "hetzner.down_held": (
        "😴 Зупиняю робочий воркер ще до старту: його сервер вимкнено, він лишається до {time} (цю годину оплачено); "
        "повідомлення або /up до того часу запустить його знову на ньому"
    ),
    "hetzner.stop_held": (
        "🔴 Робочий воркер не завершив зупинку: його сервер вимкнено, він лишається до {until} (цю годину оплачено). "
        "Контекст останнього збереження: {saved}"
    ),
    "hetzner.revoke_failed": (
        "🔴 Сертифікати завершеного запуску воркера ще не відкликано ({count} спроб: {reason}). dev-bot пробує далі; "
        "щонайпізніше вони втратять чинність самі за {hours} год"
    ),
    "hetzner.down": (
        "😴 Зупиняю робочий воркер, зберігаю контекст… Його сервер лишається до {time} (годину вже оплачено): "
        "повідомлення до того часу розбудить його за секунди"
    ),
    "hetzner.parked_down": (
        "😴 Робочий воркер уже спить; його сервер лишається до {time} (годину вже оплачено), потім його не стане"
    ),
    "hetzner.max_run": (
        "😴 Робочий воркер працює вже {hours} год, це найдовший запуск: зупиняю його, зберігаю контекст. Наступне "
        "повідомлення підніме новий"
    ),
    "idle.warning": (
        "🟡 Робочий воркер працює вже {minutes} хв після останньої відповіді, а задачі в роботі немає: "
        "можливо, висить фонова задача, що не дає йому заснути. Передав воркеру: осиротілі фонові задачі він "
        "зупинить сам і засне. /background — подивитись, /down — зупинити"
    ),
    "handover.to_worker": "🛠 Передано робочому воркеру:",
    "handover.after_stop": "🛠 Довга задача: підніму робочий воркер, щойно попередній зупиниться",
    "handover.starting": "🛠 Довга задача: піднімаю робочий воркер…",
    "handover.context": "Контекст:",
    "handover.untitled": "без назви",
    "scheduled.series": "⏰ 🔁 Регулярна задача{missed}: {text}",
    "scheduled.missed": " (пропущено повторів: {count})",
    "scheduled.task": "⏰ Запланована задача: {text}",
    # ------------------------------------------------------------------ dev-bot: alarms (alarms.tf)
    "alarm.line": "{icon} Аларм: {description} ({state})",
    "alarm.state.alarm": "спрацював",
    "alarm.state.ok": "минув",
    "alarm.process_errors": "{process}: щонайменше {threshold} збоїв зовнішніх викликів за {minutes} хв",
    "alarm.process.worker": "робочий воркер",
    "alarm.process.fast-lane": "швидка лінія",
    "alarm.lambda.dev-bot": "dev-bot (вебхук Telegram, кнопки гейта, розклад) падає або не вкладається в час",
    "alarm.lambda.dev-bot.hetzner": "dev-bot (вебхук Telegram, кнопки гейта, розклад, сервери воркера в Hetzner) падає або не вкладається в час, зокрема коли збоїть Hetzner API (наприклад, 503)",
    "alarm.lambda.dev-ops": "dev-ops (запити гейта від воркера) падає або не вкладається в час",
    "alarm.lambda.fast-lane": "швидка лінія падає або не вкладається в час",
    # ------------------------------------------------------------------ dev-bot: candidate mode (candidate.tf)
    "candidate.copying": (
        "▶️ Копіюю кандидат {tag} у захищений репозиторій і вмикаю тестовий режим… Результат прийде сюди."
    ),
    "candidate.copying_while_running": (
        "▶️ Копіюю кандидат {tag} у захищений репозиторій і вмикаю тестовий режим… Результат прийде сюди. "
        "Робочий воркер зараз працює з :latest: з кандидата підніметься наступний старт (щоб одразу: /down, потім /up)."
    ),
    "candidate.off_idle": "🧪 Тестовий режим вимкнено (година без воркера): знову :latest, кандидат {tag}",
    "candidate.off_down": "🧪 Тестовий режим вимкнено: наступний /up знову з :latest (кандидат {tag})",
    "candidate.stays": "🧪 Тестовий режим лишається: наступний /up — з кандидата {tag}",
    "candidate.check_failed": "🔴 Не вдалося перевірити образ кандидата: {reason}",
    "candidate.image_changed": (
        "🔴 Образ кандидата змінився після ✅ ({current} замість {approved}): тестовий режим вимкнено, воркер не "
        "піднімаю. Попроси новий запит dev-ops test."
    ),
    "candidate.image_missing": "немає",
    "candidate.starting": "🧪 Робочий воркер піднімається з кандидата {tag}",
    # ------------------------------------------------------------------ dev-bot: the gate's buttons
    "gate.not_found": "Запит не знайдено",
    "gate.mismatch": "Повідомлення не збігається із запитом: нічого не запускаю",
    "gate.expired": "Запит застарів (понад годину): попроси воркера зробити новий",
    "gate.decided": "Вже вирішено",
    "gate.rejected": "Відхилено",
    "gate.rejected_reply": "🚫 Відхилено",
    "gate.start_failed": "Не вдалося запустити",
    "gate.busy": "Ще виконується інша дія гейта",
    "gate.busy_reply": "⏳ Ще виконується інша дія гейта (вони йдуть по одній), нічого не запущено: за хвилину попроси воркера надіслати цей запит ще раз.",
    "gate.start_failed_reply": "🔴 Не вдалося запустити: {reason}",
    "gate.started": "Запущено",
    "gate.running": "▶️ {what}… Результат прийде сюди (CodeBuild {build})",
    "gate.what.tf": "Застосовую план",
    "gate.what.image": "Збираю і публікую {image}:latest",
    "gate.what.telegram": "Налаштовую бота",
    "gate.what.merge": "Мерджу PR #{pr}",
    "gate.what.release": "Створюю тег v{version} і публікую реліз",
    "gate.what.other": "Запускаю",
    "gate.reject_button": "🚫 Відхилити",
    # ------------------------------------------------------------------ dev-ops: the owner's requests
    "ops.image.runner": "Ранер виконує весь CI: нові джоби підуть уже на ньому.",
    "ops.image.dev-worker": "Воркер візьме його на наступному /up.",
    "ops.build.busy": "Збірка образу вже йде (по одній за раз): спробуй ще раз за кілька хвилин.",
    "ops.candidates.off": (
        "Образи-кандидати в цьому проєкті вимкнені: воркер приходить із релізів шаблону, а кандидатів збирають і "
        "тестують у самому шаблоні."
    ),
    "ops.checks.none": "перевірок нема",
    "ops.checks.pending": "ще йдуть: {names}",
    "ops.checks.failed": "впали: {names}",
    "ops.checks.green": "зелені ({count})",
    "ops.checks.absent": "перевірок CI немає (не запускались ні на цьому коміті, ні в його PR)",
    "ops.checks.via_pr": "{checks} на PR #{number}",
    "ops.checks.untested": "своїх нема, а PR #{number} змерджено, коли він відставав від main, тож його перевірки не тестували цей коміт",
    "ops.merge.request": (
        "🔀 Змерджити PR #{number} у main (squash)?\n«{title}»\n\n"
        "Коміт {sha}, файлів: {files}, +{additions}/−{deletions}; перевірки {checks}.\n"
        "{sensitive}"
        "\nДиф: {url}\n"
        "Змерджить github-gate лише цей коміт: якщо в гілку щось допушать, мердж не відбудеться. Кнопка діє годину."
    ),
    "ops.merge.sensitive": "⚠️ Чутливі шляхи:\n{paths}\n",
    "ops.merge.button": "✅ Змерджити",
    "ops.release.request": (
        "🚀 Випустити реліз {tag} з main@{sha}?\n«{subject}»\nПеревірки {checks}.\n\n{notes}\n\n"
        "github-gate створить тег на цьому коміті; далі — релізні workflow проєкту (якщо є). Кнопка діє годину."
    ),
    "ops.release.no_notes": "(у CHANGELOG.md нема розділу цієї версії)",
    "ops.release.button": "✅ Випустити",
    "ops.telegram.request": (
        "🤖 Налаштувати Telegram-бота з main@{sha}?\n«{subject}»\nПеревірки {checks}.\n\n"
        "Вебхук на dev-bot (секрет вебхука лишається), меню команд:\n{commands}\n\n"
        "Запустить CodeBuild telegram-setup з цього коміту. Кнопка діє годину."
    ),
    "ops.telegram.menu_unreadable": "(не вдалося прочитати меню з botCommands.ts)",
    "ops.telegram.button": "✅ Налаштувати",
    "ops.publish.request": (
        "🐳 Опублікувати образ {image}:latest з main@{sha}?\n«{subject}»\nПеревірки {checks}.\n\n"
        "{effect} Збере CodeBuild з цього коміту. Кнопка діє годину."
    ),
    "ops.publish.button": "✅ Опублікувати",
    "ops.test.request": (
        "🧪 Тестовий запуск воркера і fast lane з кандидата {tag}?\n"
        "Коміт {sha} «{subject}», перевірки {checks}.\n"
        "Образ {digest}…, зібраний {pushed}.\n\n"
        "Після ✅: /up підніме робочий воркер із цього образу, швидка лінія відповідатиме з нього ж, у статусі буде 🧪. "
        "Вимкнеться на /down або через годину без /up; далі знову :latest. Кнопка діє годину."
    ),
    "ops.test.button": "✅ Тестувати",
    # ------------------------------------------------------------------ dev-ops: the template update request
    "ops.template.request": (
        "🧩 Оновити платформу: {template} {current} → {version}?\nPR #{number}: {url}\n"
        "Що змінюється: {changes}.\n{steps}\nПеревірки: {checks}.\n\n"
        "Після ✅ template-apply ще раз перевірить PR, змерджить його й решту зробить сам (apply, далі кроки вище, "
        "які виконуються); потім одне повідомлення з результатом. Кнопка діє годину."
    ),
    "ops.template.part.infrastructure": "інфраструктура",
    "ops.template.part.gate": "гейт",
    "ops.template.part.gate_unknown": "можливо, гейт (не вдалося порівняти версії)",
    "ops.template.step.image": "Новий образ воркера: {answer}",
    "ops.template.step.telegram": "Налаштування бота (вебхук, меню): {answer}",
    "ops.template.step.yes": "так, {why}",
    "ops.template.step.no": "ні, без змін від {tag}",
    "ops.template.button": "✅ Оновити",
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.red": (
        "🔴 Шаблон {version}, {pr}: перевірки впали на {sha} ({names}). "
        "Запиту на оновлення не буде, доки не позеленіють: {url}/checks"
    ),
    "update.rc.moved": (
        "тег пре-релізу {version} у шаблоні перенесли на інший коміт ({recorded} → {sha}) уже після перевірок"
    ),
    "update.rc.off_main": "тег пре-релізу {version} вказує на коміт {sha}, якого немає в main шаблону",
    "update.rc.restore": " Якщо тег повернуть на {recorded}, продовжу сам.",
    "update.rc.open": "Можна закрити PR без мерджу: оновлення продовжиться з наступним релізом.{restore}",
    "update.rc.stopped": "⛔ Шаблон {version}: {what}. Оновлення зупинив, запитів більше не надсилаю. {todo}",
    "update.failed": "⚠️ Шаблон {version}: не вдалося надіслати {label}: {reason}. Спробую ще раз сам.",
    "update.label.request": "запит на оновлення з PR #{number}",
    "update.label.telegram": "запит на налаштування бота",
    "update.label.image": "запит на публікацію образу воркера",
    # ------------------------------------------------------------------ template-apply (gate/template_apply.py)
    "template.done": "✅ Платформу оновлено до {version} (з {current}, PR #{number}):",
    "template.done.applied": "• інфраструктуру застосовано: {summary}",
    "template.done.gate": " (разом із гейтом)",
    "template.done.image": (
        "• новий образ воркера опубліковано ({why}): швидка лінія вже на ньому, воркер — з наступного запуску"
    ),
    "template.done.telegram": "• бота налаштовано заново, вебхук і меню команд ({why})",
    "template.done.image_current": "• образ воркера: без змін від {tag}",
    "template.done.telegram_current": "• налаштування бота: без змін від {tag}",
    "template.why.image": "змінився відтоді, як його востаннє опубліковано з {tag}",
    "template.why.telegram": "змінилося відтоді, як бота востаннє налаштовано з {tag}",
    "template.why.unreadable": "не вдалося порівняти зміни від {tag}",
    "template.why.none": "немає запису про попередній запуск",
    "template.no_changes": "змін ресурсів немає",
    "template.checks_none": "перевірок немає",
    "template.stopped": (
        "🔴 Оновлення платформи {current} → {version} (PR #{number}) зупинено до мерджу: {cause}. Нічого не "
        "змерджено й не застосовано. Лог: {log}"
    ),
    "template.not_applied": (
        "🔴 Оновлення платформи до {version}: PR #{number} змерджено, але інфраструктуру не застосовано: {cause}. "
        "Лог: {log}\nЗастосуй локально з кореня репозиторію проєкту:\n{commands}\nПісля локального застосування "
        "решту попрошу сам, де треба: налаштування бота, потім публікацію образу воркера, по одному запиту."
    ),
    "template.partly": (
        "🟡 Платформу оновлено до {version} (PR #{number} змерджено, інфраструктуру застосовано), але {cause}. "
        "Лог: {log}"
    ),
    "template.cause.input": "дані запиту некоректні",
    "template.cause.not_update": "PR уже не є чистим перенесенням пінів шаблону поверх main (подробиці в лозі)",
    "template.cause.empty": "PR не змінює жодного файлу: main уже має ці піни (закрий PR без мерджу)",
    "template.cause.moved": "PR змінився після запиту ({head} замість {sha})",
    "template.cause.version": "PR переносить на {found}, а не на погоджену {version}",
    "template.cause.tag_moved": "тег шаблону {version} тепер вказує на {now}, а не на погоджений {tag}",
    "template.cause.tag_off_main": "тегу шаблону {version} ({tag}) немає в main шаблону",
    "template.cause.checks": "перевірки PR не зелені ({names})",
    "template.cause.not_clean": (
        "у main є незастосовані зміни ({count}: {addresses}): спершу застосуй їх (dev-ops plan), потім попроси "
        "воркера знову надіслати запит на оновлення (dev-ops update)"
    ),
    "template.cause.step": "{step} не вдався:\n{tail}",
    "template.cause.module": (
        "модуль, який завантажив terraform, — не шаблон на погодженому тегу ({source} на {commit}, тег: {tag})"
    ),
    "template.cause.merge_failed": "github-gate його не змерджив ({status}, його лог: {log})",
    "template.cause.merge_refused": "github-gate його не змерджив: «{reason}» (його лог: {log})",
    "template.cause.main_moved": "main — це {main}, а не саме мердж {merged} поверх спланованого main",
    "template.cause.outside": "план змінює ресурси поза {module}: {addresses}",
    "template.cause.boundary": (
        "план змінює permissions boundaries або те, під якою межею роль ({addresses}), а це змінює лише локальний apply"
    ),
    "template.cause.publish_failed": (
        "образ не опубліковано ({status}, його лог: {log}): попроси воркера dev-ops publish dev-worker"
    ),
    "template.cause.image_apply_failed": (
        "швидку лінію не переведено на новий образ ({detail}): попроси воркера dev-ops plan"
    ),
    "template.cause.telegram_failed": (
        "бота не налаштовано заново ({status}, його лог: {log}): попроси воркера dev-ops telegram"
    ),
    "template.cause.github": "не вдалося прочитати GitHub ({status})",
    "template.cause.unexpected": "неочікувана помилка",
    # ------------------------------------------------------------------ tf-plan / tf-apply (gate/report.py)
    "plan.head": "🏗 Terraform plan: main@{sha}\n«{subject}»",
    "plan.no_changes": "✅ Змін немає: AWS відповідає main.",
    "plan.replace": "заміна",
    "plan.replace_paths": "заміна: {paths}",
    "plan.outputs_only": "Змінюються тільки outputs: {outputs}",
    "plan.rest_in_file": "… (решта у файлі)",
    "plan.file_caption": "Повний план main@{sha}",
    "plan.gate": (
        "🔒 Зачіпає захищені ресурси (ворота воркера): {addresses}. Кнопки Apply не буде: потрібен твій локальний apply "
        "з кореня репозиторію проєкту:\n{commands}"
    ),
    "plan.unbounded": (
        "⛔ Ролі без permissions boundary: {addresses}. tf-apply такі не створює й не змінює: треба "
        "permissions_boundary = aws_iam_policy.project_boundary.arn."
    ),
    "plan.apply_button": "✅ Apply",
    "plan.footer": "Повний план — у файлі вище. Кнопка діє годину.",
    "plan.failed": "🔴 Terraform plan main@{sha} не вдався:\n\n{tail}",
    "apply.done": "✅ Apply main@{sha} застосовано: {summary}",
    "apply.failed": "🔴 Apply main@{sha} не вдався (exit {code}):\n\n{tail}",
    # ------------------------------------------------------------------ github-gate (codebuild/github_gate.py)
    "github.token_failed": "🔴 github-gate: токен App не отримано ({status}: {message})",
    "github.unknown_action": "🔴 github-gate: невідома дія {action}",
    "github.no_output": "🔴 github-gate ({action}) не відпрацював: див. CloudWatch {log_group}",
    "github.no_answer": "немає відповіді",
    "github.pr_unreadable": "🔴 Не вдалося прочитати PR #{number} ({status}), не мерджу: попроси ще раз",
    "github.pr_not_open": "🔴 PR #{number}: не відкритий (закритий), не мерджу",
    "github.pr_already_merged": "🔴 PR #{number}: не відкритий (уже змерджений), не мерджу",
    "github.pr_not_main": "🔴 PR #{number}: не в main або з форка, не мерджу",
    "github.pr_moved": "🔴 PR #{number}: після запиту в гілку допушили ({head} ≠ {sha}), не мерджу",
    "github.pr_checks": "🔴 PR #{number}: перевірки не зелені ({names}), не мерджу",
    "github.checks_none": "нема",
    "github.merged": "✅ PR #{number} змерджено в main (squash {sha}): «{title}»",
    "github.merged_anyway": (
        "✅ PR #{number} змерджено в main ({sha}): виклик мерджу не вдався ({status}), але на main саме схвалений "
        "вміст «{title}»"
    ),
    "github.merged_anyway_open": "; PR лишився відкритим: закрий його вручну",
    "github.merge_failed": "🔴 PR #{number}: GitHub не змерджив ({status}: {message})",
    "github.release_bad_input": "🔴 Реліз: неправильна версія або коміт",
    "github.release_tag_exists": "🔴 Реліз: тег v{version} уже існує",
    "github.release_not_main": "🔴 Реліз: коміт {sha} не з main",
    "github.release_unreadable": (
        "🔴 Реліз v{version}: не вдалося прочитати {what} з GitHub ({status}), не випускаю: попроси ще раз"
    ),
    "github.release_version_mismatch": "🔴 Реліз: у package.json коміту {sha} версія {found}, а не {version}",
    "github.release_tag_failed": "🔴 Реліз: тег v{version} не створено ({status}: {message})",
    "github.release_tagged": "✅ Реліз v{version}: тег створено на main@{sha}",
    "github.release_waiting": "Тег v{version} створено на main@{sha}, чекаю на release.yml",
    "github.release_wrong_author": "🔴 Реліз v{version}: його створив не release.yml ({login})",
    "github.release_no_asset": "🔴 Реліз v{version}: нема {asset} від release.yml",
    "github.release_timeout": "🔴 Реліз v{version}: release.yml не опублікував реліз за {minutes} хв",
    "github.release_wrong_version": "🔴 Реліз v{version}: у {asset} з релізу інша @version",
    "github.release_no_attestation": (
        "🔴 Реліз v{version}: {asset} без атестації release.yml з тегу ({detail}), не публікую"
    ),
    "github.branch_failed": "🔴 Гілку {branch} не створено ({status}: {message})",
    "github.asset_unreadable": (
        "🔴 Реліз v{version}: тег створено, але не вдалося прочитати {what} ({status}): {asset} не опубліковано в гілку "
        "{branch}"
    ),
    "github.asset_failed": "🔴 {asset} v{version} не записано в гілку {branch} ({status}: {message})",
    "github.released": (
        "✅ Реліз v{version} опубліковано: тег на main@{sha}, release.yml зібрав реліз, {asset} у гілці "
        "{branch} ({url}); клієнти, що читають файл з цієї гілки, оновляться звідти"
    ),
    # ------------------------------------------------------------------ the other builds' result lines (buildspecs)
    "publish.done": "✅ Образ {image}:latest опубліковано з main@{ref}",
    "publish.failed": "🔴 Публікація {image}:latest з main@{ref} не вдалася, лог: {build}",
    "publish.plan_refused": (
        "🟡 Після публікації план не запитано (він переводить fast lane на новий образ): {reason}. "
        "Воркер запросить його через dev-ops plan, коли перевірки main стануть зеленими."
    ),
    "telegram.done": "✅ Telegram-бота налаштовано з main@{ref}:",
    "telegram.failed": "🔴 Налаштування Telegram-бота з main@{ref} не вдалося:",
    "candidate.on": (
        "🧪 Тестовий режим: кандидат {tag} ({digest}…). Швидка лінія вже на ньому; /up підніме робочий воркер із "
        "нього, /down вимкне (або година без воркера)."
    ),
    "candidate.failed": "🔴 Тестовий режим не ввімкнено (кандидат {tag}), лог: {build}",
}

PL = {
    # ------------------------------------------------------------------ failure reasons (gate_common.owner_reason)
    "reason.timeout": "nie odpowiedziało na czas",
    "reason.network": "zerwane połączenie",
    "reason.rate_limit": "za dużo zapytań, limit",
    "reason.overloaded": "usługa przeciążona",
    "reason.unavailable": "usługa chwilowo niedostępna",
    "reason.access_denied": "brak dostępu",
    "reason.not_found": "nie znaleziono",
    "reason.disk_full": "skończyło się miejsce na dysku",
    "reason.context_full": "kontekst jest pełny: skompresuj go przez /compact",
    "reason.unknown": "błąd wewnętrzny",
    "reason.with_details": "{reason} (szczegóły w logach)",
    # ------------------------------------------------------------------ ECS failures (dev_bot.ecs_reason)
    "ecs.no_capacity": "AWS nie ma teraz wolnej mocy obliczeniowej, spróbuj trochę później",
    "ecs.spot": "AWS odebrał moc obliczeniową, na której działał worker",
    "ecs.secrets": "worker nie zdołał odczytać swoich sekretów",
    "ecs.image_pull": "nie udało się pobrać obrazu workera",
    "ecs.out_of_memory": "workerowi zabrakło pamięci",
    "ecs.task_setup": "AWS nie zdołał przygotować taska do startu",
    "ecs.down_timeout": "po /down worker nie zdążył zakończyć się sam i został zatrzymany",
    "ecs.stopped_by_user": "task zatrzymano ręcznie poza botem",
    "ecs.scheduler": "task zatrzymał planista ECS",
    "ecs.maintenance": "AWS zatrzymał task z powodu prac konserwacyjnych",
    "ecs.start_failed": "task nie zdołał wystartować",
    "ecs.process_failed": "proces workera zakończył się błędem",
    # ------------------------------------------------------------------ dev-bot: the worker
    "up.running": "🛠 Worker już działa",
    "up.starting_already": "🛠 Worker już się uruchamia",
    "up.previous_stopping": "🛠 Poprzedni worker jeszcze się wyłącza: uruchomię nowy, gdy tylko się zatrzyma",
    "up.starting": "🛠 Uruchamiam workera…",
    "down.not_running": "😴 Worker i tak nie jest uruchomiony",
    "down.stopping": "😴 Zatrzymuję workera, zapisuję kontekst…",
    "worker.start_failed": "🔴 Nie udało się uruchomić workera: {reason}",
    "worker.previous_stopped_starting": "🛠 Poprzedni worker już się zatrzymał: uruchamiam nowy…",
    "worker.starting_new": "🛠 Uruchamiam nowego workera…",
    "forward.previous_stopping": "🛠 Poprzedni worker jeszcze się wyłącza: uruchomię nowy i przekażę wiadomość",
    "forward.starting": "🛠 Worker nie był uruchomiony: uruchamiam, przekażę wiadomość, gdy tylko wstanie",
    "forward.queued": "📥 Otrzymałem, przekażę, gdy tylko worker wstanie",
    "agents.no_worker": "🤖 Worker nie jest uruchomiony: subagentów nie ma",
    "callback.no_worker": "Worker nie jest uruchomiony: /up",
    "update.unsupported.named": "Nie obsługuję takiego typu wiadomości: {kind}.",
    "update.unsupported.other": "Nie obsługuję takiego typu wiadomości.",
    "update.supported": "Czytam: {kinds}.",
    "update.kind.sticker": "naklejka",
    "update.kind.video_note": "wideowiadomość",
    "update.kind.video": "wideo",
    "update.kind.animation": "GIF",
    "update.kind.story": "relacja",
    "update.kind.game": "gra",
    "update.kind.invoice": "faktura",
    "update.kind.paid_media": "płatne media",
    "update.kind.giveaway": "losowanie",
    "update.read.text": "tekst",
    "update.read.caption": "podpisy do mediów",
    "update.read.rich_text": "sformatowany tekst",
    "update.read.photo": "zdjęcia",
    "update.read.voice": "głosówki",
    "update.read.audio": "audio",
    "update.read.file": "pliki",
    "update.read.checklist": "checklisty",
    "update.read.poll": "ankiety",
    "update.read.place": "lokalizacje",
    "update.read.contact": "kontakty",
    "update.read.dice": "kostki",
    "start.help": (
        "Pisz tutaj: na zwykłe pytania odpowiada szybki pomocnik, długie zadania przekazuje workerowi. "
        "/up uruchamia workera, /down go zatrzymuje; "
        "/mode to tryb (bypass, auto, manual, plan), /model, /effort, /agents to subagenci, /plans to zapisane plany, "
        "/compact kompresuje kontekst, /context to limity, /background to zadania w tle, /voice to głos, "
        "/timezone to strefa czasowa, /scheduled to zaplanowane zadania, /status przypina status, /language to język."
    ),
    "stopped.previous": "😴 Poprzedni worker zatrzymany",
    "stopped.worker": "😴 Worker zatrzymany",
    "stopped.no_reason": "ECS nie podał przyczyny",
    "stopped.exit_code": " (kod wyjścia {code})",
    "stopped.unexpected": (
        "🔴 Worker nieoczekiwanie się zatrzymał{code}: {reason}. Kontekst z ostatniego zapisu: {saved}"
    ),
    "stopped.never_saved": "brak",
    "hetzner.start_failed": (
        "🔴 Serwer workera zatrzymał się, zanim worker wystartował (nie udało się go przygotować: szczegóły w grupie "
        "logów workera, strumień hetzner/…/host). Kontekst ostatniego zapisu: {saved}"
    ),
    "hetzner.not_created": "🔴 Serwer workera nie został utworzony: wyślij wiadomość jeszcze raz albo /up",
    "hetzner.stopped_unexpected": (
        "🔴 Worker niespodziewanie się zatrzymał: jego serwer wyłączył się bez zatrzymania samego workera. Kontekst "
        "ostatniego zapisu: {saved}"
    ),
    "hetzner.no_heartbeat": (
        "🔴 Worker przestał odpowiadać ({minutes} min bez sygnału życia): jego serwer usunięto. Kontekst ostatniego "
        "zapisu: {saved}"
    ),
    "hetzner.server_gone": "🔴 Serwera workera już nie ma (usunięto go poza botem). Kontekst ostatniego zapisu: {saved}",
    "hetzner.unknown_server": "🔴 Usunąłem serwer workera, który nie należy do bieżącego uruchomienia: {name}",
    "hetzner.waking": "🛠 Budzę workera na jego serwerze (ta godzina jest już opłacona)…",
    "hetzner.restarting": (
        "🔴 Worker niespodziewanie się zatrzymał: jego serwer wyłączył się bez zatrzymania workera. Uruchamiam go "
        "ponownie na tym samym serwerze (ta godzina jest opłacona); wiadomości na niego czekają. Kontekst ostatniego "
        "zapisu: {saved}"
    ),
    "hetzner.start_retry": (
        "🔴 Worker nie wystartował na swoim serwerze (szczegóły: grupa logów workera, strumień hetzner/…/host). "
        "Próbuję ponownie na tym samym serwerze; wiadomości na niego czekają"
    ),
    "hetzner.no_heartbeat_restart": (
        "🔴 Worker przestał odpowiadać ({minutes} min bez sygnału życia): uruchamiam go ponownie na tym samym "
        "serwerze. Kontekst ostatniego zapisu: {saved}"
    ),
    "hetzner.not_back": (
        "🔴 Worker nie wrócił na swoim serwerze ({reason}). Serwer zostaje do {until} (ta godzina jest opłacona): "
        "wiadomość albo /up przed tym czasem spróbuje ponownie na nim; potem następna wiadomość uruchomi nowego"
    ),
    "hetzner.reason.stayed_off": "serwer pozostaje wyłączony",
    "hetzner.reason.no_sign_of_life": "brak oznak życia workera {minutes} min po ostatnim ponownym uruchomieniu",
    "hetzner.retrying": "🛠 Ponownie próbuję uruchomić workera na jego serwerze…",
    "hetzner.down_held": (
        "😴 Zatrzymuję workera przed startem: jego serwer jest wyłączony i zostaje do {time} (ta godzina jest "
        "opłacona); wiadomość albo /up przed tym czasem uruchomi go ponownie na nim"
    ),
    "hetzner.stop_held": (
        "🔴 Worker nie zakończył zatrzymania: jego serwer jest wyłączony i zostaje do {until} (ta godzina jest "
        "opłacona). Kontekst ostatniego zapisu: {saved}"
    ),
    "hetzner.revoke_failed": (
        "🔴 Certyfikaty zakończonego uruchomienia workera nie są jeszcze unieważnione ({count} prób: {reason}). dev-bot "
        "próbuje dalej; najpóźniej wygasną same za {hours} h"
    ),
    "hetzner.down": (
        "😴 Zatrzymuję workera, zapisuję kontekst… Jego serwer zostaje do {time} (godzina już opłacona): wiadomość "
        "przed tym czasem obudzi go w kilka sekund"
    ),
    "hetzner.parked_down": (
        "😴 Worker już śpi; jego serwer zostaje do {time} (godzina już opłacona), potem zniknie"
    ),
    "hetzner.max_run": (
        "😴 Worker działa już {hours} h, to najdłuższe uruchomienie: zatrzymuję go, zapisuję kontekst. Następna "
        "wiadomość uruchomi nowego"
    ),
    "idle.warning": (
        "🟡 Worker działa już {minutes} min od ostatniej odpowiedzi, a żadnego zadania w toku nie ma: "
        "może wisi zadanie w tle, które nie pozwala mu zasnąć. Przekazałem to workerowi: osierocone zadania w tle "
        "zatrzyma sam i zaśnie. /background, aby zobaczyć, /down, aby zatrzymać"
    ),
    "handover.to_worker": "🛠 Przekazano workerowi:",
    "handover.after_stop": "🛠 Długie zadanie: uruchomię workera, gdy tylko poprzedni się zatrzyma",
    "handover.starting": "🛠 Długie zadanie: uruchamiam workera…",
    "handover.context": "Kontekst:",
    "handover.untitled": "bez nazwy",
    "scheduled.series": "⏰ 🔁 Zadanie cykliczne{missed}: {text}",
    "scheduled.missed": " (pominięte powtórzenia: {count})",
    "scheduled.task": "⏰ Zaplanowane zadanie: {text}",
    # ------------------------------------------------------------------ dev-bot: alarms (alarms.tf)
    "alarm.line": "{icon} Alarm: {description} ({state})",
    "alarm.state.alarm": "włączony",
    "alarm.state.ok": "minął",
    "alarm.process_errors": "{process}: co najmniej {threshold} awarii wywołań zewnętrznych w {minutes} min",
    "alarm.process.worker": "worker",
    "alarm.process.fast-lane": "szybka ścieżka",
    "alarm.lambda.dev-bot": "dev-bot (webhook Telegrama, przyciski bramki, harmonogram) pada lub nie mieści się w czasie",
    "alarm.lambda.dev-bot.hetzner": "dev-bot (webhook Telegrama, przyciski bramki, harmonogram, serwery workera w Hetznerze) pada lub nie mieści się w czasie, także gdy zawodzi API Hetznera (np. 503)",
    "alarm.lambda.dev-ops": "dev-ops (prośby workera do bramki) pada lub nie mieści się w czasie",
    "alarm.lambda.fast-lane": "szybka ścieżka pada lub nie mieści się w czasie",
    # ------------------------------------------------------------------ dev-bot: candidate mode (candidate.tf)
    "candidate.copying": (
        "▶️ Kopiuję kandydata {tag} do chronionego repozytorium i włączam tryb testowy… Wynik przyjdzie tutaj."
    ),
    "candidate.copying_while_running": (
        "▶️ Kopiuję kandydata {tag} do chronionego repozytorium i włączam tryb testowy… Wynik przyjdzie tutaj. "
        "Worker działa teraz na :latest: z kandydata wystartuje następne uruchomienie (od razu: /down, potem /up)."
    ),
    "candidate.off_idle": "🧪 Tryb testowy wyłączony (godzina bez workera): znowu :latest, kandydat {tag}",
    "candidate.off_down": "🧪 Tryb testowy wyłączony: następny /up znowu z :latest (kandydat {tag})",
    "candidate.stays": "🧪 Tryb testowy zostaje: następny /up z kandydata {tag}",
    "candidate.check_failed": "🔴 Nie udało się sprawdzić obrazu kandydata: {reason}",
    "candidate.image_changed": (
        "🔴 Obraz kandydata zmienił się po ✅ ({current} zamiast {approved}): tryb testowy wyłączony, workera nie "
        "uruchamiam. Poproś o nową prośbę dev-ops test."
    ),
    "candidate.image_missing": "brak",
    "candidate.starting": "🧪 Worker uruchamia się z kandydata {tag}",
    # ------------------------------------------------------------------ dev-bot: the gate's buttons
    "gate.not_found": "Nie znaleziono prośby",
    "gate.mismatch": "Wiadomość nie zgadza się z prośbą: niczego nie uruchamiam",
    "gate.expired": "Prośba jest nieaktualna (ponad godzinę): poproś workera o nową",
    "gate.decided": "Już rozstrzygnięte",
    "gate.rejected": "Odrzucono",
    "gate.rejected_reply": "🚫 Odrzucono",
    "gate.start_failed": "Nie udało się uruchomić",
    "gate.busy": "Trwa inna akcja bramki",
    "gate.busy_reply": "⏳ Trwa jeszcze inna akcja bramki (idą po jednej), nic nie uruchomiono: za minutę poproś workera o ponowne wysłanie tej prośby.",
    "gate.start_failed_reply": "🔴 Nie udało się uruchomić: {reason}",
    "gate.started": "Uruchomiono",
    "gate.running": "▶️ {what}… Wynik przyjdzie tutaj (CodeBuild {build})",
    "gate.what.tf": "Stosuję plan",
    "gate.what.image": "Buduję i publikuję {image}:latest",
    "gate.what.telegram": "Konfiguruję bota",
    "gate.what.merge": "Merguję PR #{pr}",
    "gate.what.release": "Tworzę tag v{version} i publikuję wydanie",
    "gate.what.other": "Uruchamiam",
    "gate.reject_button": "🚫 Odrzuć",
    # ------------------------------------------------------------------ dev-ops: the owner's requests
    "ops.image.runner": "Runner wykonuje całe CI: nowe joby pójdą już na nim.",
    "ops.image.dev-worker": "Worker weźmie go przy następnym /up.",
    "ops.build.busy": "Budowanie obrazu już trwa (jedno naraz): spróbuj ponownie za kilka minut.",
    "ops.candidates.off": (
        "Obrazy kandydackie są w tym projekcie wyłączone: worker przychodzi z wydań szablonu, a kandydatów buduje się "
        "i testuje w samym szablonie."
    ),
    "ops.checks.none": "brak sprawdzeń",
    "ops.checks.pending": "jeszcze trwają: {names}",
    "ops.checks.failed": "nie przeszły: {names}",
    "ops.checks.green": "zielone ({count})",
    "ops.checks.absent": "brak sprawdzeń CI (nie uruchomiono ich ani na tym commicie, ani w jego PR)",
    "ops.checks.via_pr": "{checks} w PR #{number}",
    "ops.checks.untested": "brak własnych, a PR #{number} scalono, gdy był za main, więc jego sprawdzenia nie testowały tego commita",
    "ops.merge.request": (
        "🔀 Zmergować PR #{number} do main (squash)?\n„{title}”\n\n"
        "Commit {sha}, plików: {files}, +{additions}/−{deletions}; sprawdzenia {checks}.\n"
        "{sensitive}"
        "\nDiff: {url}\n"
        "github-gate zmerguje tylko ten commit: jeśli do gałęzi coś dopchną, merge się nie odbędzie. Przycisk działa godzinę."
    ),
    "ops.merge.sensitive": "⚠️ Wrażliwe ścieżki:\n{paths}\n",
    "ops.merge.button": "✅ Zmerguj",
    "ops.release.request": (
        "🚀 Wydać {tag} z main@{sha}?\n„{subject}”\nSprawdzenia {checks}.\n\n{notes}\n\n"
        "github-gate utworzy tag na tym commicie; dalej workflow wydań projektu (jeśli są). Przycisk działa godzinę."
    ),
    "ops.release.no_notes": "(w CHANGELOG.md nie ma sekcji tej wersji)",
    "ops.release.button": "✅ Wydaj",
    "ops.telegram.request": (
        "🤖 Skonfigurować bota Telegram z main@{sha}?\n„{subject}”\nSprawdzenia {checks}.\n\n"
        "Webhook na dev-bot (sekret webhooka zostaje), menu komend:\n{commands}\n\n"
        "Uruchomi CodeBuild telegram-setup z tego commita. Przycisk działa godzinę."
    ),
    "ops.telegram.menu_unreadable": "(nie udało się odczytać menu z botCommands.ts)",
    "ops.telegram.button": "✅ Skonfiguruj",
    "ops.publish.request": (
        "🐳 Opublikować obraz {image}:latest z main@{sha}?\n„{subject}”\nSprawdzenia {checks}.\n\n"
        "{effect} Zbuduje go CodeBuild z tego commita. Przycisk działa godzinę."
    ),
    "ops.publish.button": "✅ Opublikuj",
    "ops.test.request": (
        "🧪 Testowe uruchomienie workera i fast lane z kandydata {tag}?\n"
        "Commit {sha} „{subject}”, sprawdzenia {checks}.\n"
        "Obraz {digest}…, zbudowany {pushed}.\n\n"
        "Po ✅: /up uruchomi workera z tego obrazu, szybka ścieżka będzie odpowiadać z niego, w statusie będzie 🧪. "
        "Wyłączy się po /down albo po godzinie bez /up; potem znowu :latest. Przycisk działa godzinę."
    ),
    "ops.test.button": "✅ Testuj",
    # ------------------------------------------------------------------ dev-ops: the template update request
    "ops.template.request": (
        "🧩 Zaktualizować platformę: {template} {current} → {version}?\nPR #{number}: {url}\n"
        "Co się zmienia: {changes}.\n{steps}\nSprawdzenia: {checks}.\n\n"
        "Po ✅ template-apply jeszcze raz sprawdzi PR, zmerguje go i resztę zrobi sam (apply, potem kroki powyżej, "
        "które się wykonają); potem jedna wiadomość z wynikiem. Przycisk działa godzinę."
    ),
    "ops.template.part.infrastructure": "infrastruktura",
    "ops.template.part.gate": "bramka",
    "ops.template.part.gate_unknown": "być może bramka (nie udało się porównać wersji)",
    "ops.template.step.image": "Nowy obraz workera: {answer}",
    "ops.template.step.telegram": "Konfiguracja bota (webhook, menu): {answer}",
    "ops.template.step.yes": "tak, {why}",
    "ops.template.step.no": "nie, bez zmian od {tag}",
    "ops.template.button": "✅ Aktualizuj",
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.red": (
        "🔴 Szablon {version}, {pr}: sprawdzenia nie przeszły na {sha} ({names}). "
        "Prośby o aktualizację nie będzie, dopóki nie będą zielone: {url}/checks"
    ),
    "update.rc.moved": (
        "tag przedwydania {version} w szablonie przeniesiono na inny commit ({recorded} → {sha}) już po sprawdzeniach"
    ),
    "update.rc.off_main": "tag przedwydania {version} wskazuje na commit {sha}, którego nie ma w main szablonu",
    "update.rc.restore": " Jeśli tag wróci na {recorded}, będę kontynuować sam.",
    "update.rc.open": "Możesz zamknąć PR bez merge'a: aktualizacja ruszy z następnym wydaniem.{restore}",
    "update.rc.stopped": "⛔ Szablon {version}: {what}. Aktualizację zatrzymałem, więcej próśb nie wysyłam. {todo}",
    "update.failed": "⚠️ Szablon {version}: nie udało się wysłać: {label}: {reason}. Spróbuję znowu sam.",
    "update.label.request": "prośba o aktualizację z PR #{number}",
    "update.label.telegram": "prośba o konfigurację bota",
    "update.label.image": "prośba o publikację obrazu workera",
    # ------------------------------------------------------------------ template-apply (gate/template_apply.py)
    "template.done": "✅ Platforma zaktualizowana do {version} (z {current}, PR #{number}):",
    "template.done.applied": "• infrastruktura zastosowana: {summary}",
    "template.done.gate": " (razem z bramką)",
    "template.done.image": (
        "• nowy obraz workera opublikowany ({why}): szybka ścieżka już na nim, worker od następnego startu"
    ),
    "template.done.telegram": "• bot skonfigurowany ponownie, webhook i menu poleceń ({why})",
    "template.done.image_current": "• obraz workera: bez zmian od {tag}",
    "template.done.telegram_current": "• konfiguracja bota: bez zmian od {tag}",
    "template.why.image": "zmienił się od ostatniej publikacji z {tag}",
    "template.why.telegram": "zmieniła się od ostatniej konfiguracji bota z {tag}",
    "template.why.unreadable": "nie udało się porównać zmian od {tag}",
    "template.why.none": "brak zapisu o wcześniejszym uruchomieniu",
    "template.no_changes": "bez zmian zasobów",
    "template.checks_none": "brak sprawdzeń",
    "template.stopped": (
        "🔴 Aktualizacja platformy {current} → {version} (PR #{number}) zatrzymana przed merge'em: {cause}. Nic nie "
        "zostało zmergowane ani zastosowane. Log: {log}"
    ),
    "template.not_applied": (
        "🔴 Aktualizacja platformy do {version}: PR #{number} zmergowany, ale infrastruktura nie jest zastosowana: "
        "{cause}. Log: {log}\nZastosuj lokalnie z katalogu głównego repozytorium projektu:\n{commands}\nPo lokalnym "
        "zastosowaniu o resztę poproszę sam, gdzie trzeba: konfigurację bota, potem publikację obrazu workera, po jednej "
        "prośbie."
    ),
    "template.partly": (
        "🟡 Platforma zaktualizowana do {version} (PR #{number} zmergowany, infrastruktura zastosowana), ale {cause}. "
        "Log: {log}"
    ),
    "template.cause.input": "dane prośby są niepoprawne",
    "template.cause.not_update": "PR nie jest już czystym przesunięciem pinów szablonu na main (szczegóły w logu)",
    "template.cause.empty": "PR nie zmienia żadnego pliku: main ma już te piny (zamknij PR bez merge)",
    "template.cause.moved": "PR zmienił się po prośbie ({head} zamiast {sha})",
    "template.cause.version": "PR przesuwa na {found}, a nie na zatwierdzoną {version}",
    "template.cause.tag_moved": "tag szablonu {version} wskazuje teraz na {now}, a nie na zatwierdzony {tag}",
    "template.cause.tag_off_main": "tagu szablonu {version} ({tag}) nie ma w main szablonu",
    "template.cause.checks": "sprawdzenia PR nie są zielone ({names})",
    "template.cause.not_clean": (
        "main ma niezastosowane zmiany ({count}: {addresses}): najpierw je zastosuj (dev-ops plan), potem poproś "
        "workera o ponowną prośbę o aktualizację (dev-ops update)"
    ),
    "template.cause.step": "{step} się nie powiódł:\n{tail}",
    "template.cause.module": (
        "moduł pobrany przez terraform to nie szablon na zatwierdzonym tagu ({source} na {commit}, tag: {tag})"
    ),
    "template.cause.merge_failed": "github-gate go nie zmergował ({status}, jego log: {log})",
    "template.cause.merge_refused": "github-gate go nie zmergował: „{reason}” (jego log: {log})",
    "template.cause.main_moved": "main to {main}, a nie dokładnie merge {merged} na zaplanowanym main",
    "template.cause.outside": "plan zmienia zasoby poza {module}: {addresses}",
    "template.cause.boundary": (
        "plan zmienia permissions boundaries lub to, pod którą granicą jest rola ({addresses}), a to zmienia tylko "
        "lokalny apply"
    ),
    "template.cause.publish_failed": (
        "obraz nie został opublikowany ({status}, jego log: {log}): poproś workera o dev-ops publish dev-worker"
    ),
    "template.cause.image_apply_failed": (
        "szybka ścieżka nie przeszła na nowy obraz ({detail}): poproś workera o dev-ops plan"
    ),
    "template.cause.telegram_failed": (
        "bot nie został skonfigurowany ponownie ({status}, jego log: {log}): poproś workera o dev-ops telegram"
    ),
    "template.cause.github": "nie udało się odczytać GitHuba ({status})",
    "template.cause.unexpected": "nieoczekiwany błąd",
    # ------------------------------------------------------------------ tf-plan / tf-apply (gate/report.py)
    "plan.head": "🏗 Terraform plan: main@{sha}\n„{subject}”",
    "plan.no_changes": "✅ Brak zmian: AWS odpowiada main.",
    "plan.replace": "zastąpienie",
    "plan.replace_paths": "zastąpienie: {paths}",
    "plan.outputs_only": "Zmieniają się tylko outputs: {outputs}",
    "plan.rest_in_file": "… (reszta w pliku)",
    "plan.file_caption": "Pełny plan main@{sha}",
    "plan.gate": (
        "🔒 Dotyka chronionych zasobów (bramki workera): {addresses}. Przycisku Apply nie będzie: potrzebny twój lokalny "
        "apply z katalogu głównego repozytorium projektu:\n{commands}"
    ),
    "plan.unbounded": (
        "⛔ Role bez permissions boundary: {addresses}. tf-apply takich nie tworzy ani nie zmienia: potrzebne "
        "permissions_boundary = aws_iam_policy.project_boundary.arn."
    ),
    "plan.apply_button": "✅ Apply",
    "plan.footer": "Pełny plan jest w pliku wyżej. Przycisk działa godzinę.",
    "plan.failed": "🔴 Terraform plan main@{sha} się nie udał:\n\n{tail}",
    "apply.done": "✅ Apply main@{sha} zastosowany: {summary}",
    "apply.failed": "🔴 Apply main@{sha} się nie udał (exit {code}):\n\n{tail}",
    # ------------------------------------------------------------------ github-gate (codebuild/github_gate.py)
    "github.token_failed": "🔴 github-gate: nie otrzymano tokenu App ({status}: {message})",
    "github.unknown_action": "🔴 github-gate: nieznana akcja {action}",
    "github.no_output": "🔴 github-gate ({action}) nie zadziałał: zob. CloudWatch {log_group}",
    "github.no_answer": "brak odpowiedzi",
    "github.pr_unreadable": "🔴 Nie udało się odczytać PR #{number} ({status}), nie merguję: poproś jeszcze raz",
    "github.pr_not_open": "🔴 PR #{number}: nie jest otwarty (zamknięty), nie merguję",
    "github.pr_already_merged": "🔴 PR #{number}: nie jest otwarty (już zmergowany), nie merguję",
    "github.pr_not_main": "🔴 PR #{number}: nie do main albo z forka, nie merguję",
    "github.pr_moved": "🔴 PR #{number}: po prośbie do gałęzi coś dopchnięto ({head} ≠ {sha}), nie merguję",
    "github.pr_checks": "🔴 PR #{number}: sprawdzenia nie są zielone ({names}), nie merguję",
    "github.checks_none": "brak",
    "github.merged": "✅ PR #{number} zmergowany do main (squash {sha}): „{title}”",
    "github.merged_anyway": (
        "✅ PR #{number} zmergowany do main ({sha}): wywołanie merge się nie udało ({status}), ale w main jest właśnie "
        "zatwierdzona treść „{title}”"
    ),
    "github.merged_anyway_open": "; PR został otwarty: zamknij go ręcznie",
    "github.merge_failed": "🔴 PR #{number}: GitHub nie zmergował ({status}: {message})",
    "github.release_bad_input": "🔴 Wydanie: nieprawidłowa wersja lub commit",
    "github.release_tag_exists": "🔴 Wydanie: tag v{version} już istnieje",
    "github.release_not_main": "🔴 Wydanie: commit {sha} nie jest z main",
    "github.release_unreadable": (
        "🔴 Wydanie v{version}: nie udało się odczytać {what} z GitHuba ({status}), nie wydaję: poproś jeszcze raz"
    ),
    "github.release_version_mismatch": "🔴 Wydanie: w package.json commita {sha} wersja {found}, a nie {version}",
    "github.release_tag_failed": "🔴 Wydanie: nie utworzono tagu v{version} ({status}: {message})",
    "github.release_tagged": "✅ Wydanie v{version}: tag utworzony na main@{sha}",
    "github.release_waiting": "Tag v{version} utworzony na main@{sha}, czekam na release.yml",
    "github.release_wrong_author": "🔴 Wydanie v{version}: nie utworzył go release.yml ({login})",
    "github.release_no_asset": "🔴 Wydanie v{version}: brak {asset} od release.yml",
    "github.release_timeout": "🔴 Wydanie v{version}: release.yml nie opublikował wydania w {minutes} min",
    "github.release_wrong_version": "🔴 Wydanie v{version}: {asset} z wydania ma inną @version",
    "github.release_no_attestation": (
        "🔴 Wydanie v{version}: {asset} bez atestacji release.yml z tagu ({detail}), nie publikuję"
    ),
    "github.branch_failed": "🔴 Nie utworzono gałęzi {branch} ({status}: {message})",
    "github.asset_unreadable": (
        "🔴 Wydanie v{version}: tag utworzono, ale nie udało się odczytać {what} ({status}): {asset} nie opublikowano "
        "w gałęzi {branch}"
    ),
    "github.asset_failed": "🔴 {asset} v{version} nie zapisano w gałęzi {branch} ({status}: {message})",
    "github.released": (
        "✅ Wydanie v{version} opublikowane: tag na main@{sha}, release.yml zbudował wydanie, {asset} w gałęzi "
        "{branch} ({url}); klienci czytający plik z tej gałęzi zaktualizują się stamtąd"
    ),
    # ------------------------------------------------------------------ the other builds' result lines (buildspecs)
    "publish.done": "✅ Obraz {image}:latest opublikowany z main@{ref}",
    "publish.failed": "🔴 Publikacja {image}:latest z main@{ref} się nie udała, log: {build}",
    "publish.plan_refused": (
        "🟡 Po publikacji nie poproszono o plan (przełącza fast lane na nowy obraz): {reason}. "
        "Worker poprosi o niego przez dev-ops plan, gdy sprawdzenia main będą zielone."
    ),
    "telegram.done": "✅ Bot Telegram skonfigurowany z main@{ref}:",
    "telegram.failed": "🔴 Konfiguracja bota Telegram z main@{ref} się nie udała:",
    "candidate.on": (
        "🧪 Tryb testowy: kandydat {tag} ({digest}…). Szybka ścieżka już na nim działa; /up uruchomi z niego "
        "workera, /down wyłączy (albo godzina bez workera)."
    ),
    "candidate.failed": "🔴 Tryb testowy nie został włączony (kandydat {tag}), log: {build}",
}

# The chat languages: code → catalogue (the codes of scripts/dev-worker/src/constants/i18n.ts)
MESSAGES = {"en": EN, "uk": UK, "pl": PL}


def is_language(value):
    """Whether `value` is the code of a chat language (a key of MESSAGES)."""
    return isinstance(value, str) and value in MESSAGES


def valid_language(value):
    """`value` when it is a known language, else the default."""
    return value if is_language(value) else DEFAULT_LANGUAGE


def settings_language(settings):
    """The language of the worker's settings file (`shared.language`), or the default when the file is missing,
    unreadable (None) or names no known language."""
    shared = settings.get("shared") if isinstance(settings, dict) else None
    return valid_language(shared.get("language") if isinstance(shared, dict) else None)


def environment_language(environ=None):
    """A CodeBuild project's language: GATE_LANGUAGE as the Lambda that started it set it, else the default."""
    return valid_language((os.environ if environ is None else environ).get(LANGUAGE_ENV))


def local_apply_commands(terraform_dir, layer_script):
    """The owner's local apply of main (a gate change), from the project repository's root: the same commands in every
    language (template-apply's message of a merge it could not apply, tf-plan's report of a plan that touches the
    gate). layer_script: the
    module's lambda/build-layer.sh relative to that root."""
    return "\n".join(
        [
            "git checkout main && git pull",
            f"terraform -chdir={terraform_dir} init",
            f"bash {layer_script}",
            f"terraform -chdir={terraform_dir} plan -out=tfplan",
            f"terraform -chdir={terraform_dir} apply tfplan",
        ]
    )


def template_step_why(lang, step, state):
    """Why a template update runs a step (`state`: its entry of template_pins.published_steps): its inputs changed since
    what it last ran from, the changes since could not be compared, or nothing was recorded."""
    if state["why"] == "changed":
        return t(lang, f"template.why.{step}", tag=state["from"])
    if state["why"] == "unreadable":
        return t(lang, "template.why.unreadable", tag=state["from"])
    return t(lang, "template.why.none")


def template_steps(lang, steps):
    """The lines of a template update request (dev-ops' request, the scheduler's PR): per step of
    template_pins.published_steps whether the update runs it, and why."""
    lines = []
    for step, state in steps.items():
        if state["run"]:
            answer = t(lang, "ops.template.step.yes", why=template_step_why(lang, step, state))
        else:
            answer = t(lang, "ops.template.step.no", tag=state["from"])
        lines.append(t(lang, f"ops.template.step.{step}", answer=answer))
    return "\n".join(lines)


def t(lang, key, **params):
    """The phrase `key` in `lang` (the default language for an unknown one) with its placeholders filled. A key
    missing in a catalogue is a bug: KeyError."""
    return MESSAGES[valid_language(lang)][key].format(**params)


def placeholders(template):
    """The set of placeholder names of a catalogue entry."""
    return {field for _text, field, _spec, _conversion in string.Formatter().parse(template) if field is not None}


def main(argv):
    """`gate_messages.py <key> [name=value …]`: print the phrase in the build's language (GATE_LANGUAGE)."""
    if not argv:
        print("usage: gate_messages.py <key> [name=value ...]", file=sys.stderr)
        return 2
    params = dict(argument.split("=", 1) for argument in argv[1:] if "=" in argument)
    print(t(environment_language(), argv[0], **params))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
