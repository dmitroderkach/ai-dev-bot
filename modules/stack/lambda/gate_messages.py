"""The gate's chat texts: one catalogue per chat language (a dict, one entry per phrase), English the default.

Used by the gate's Lambdas (dev_bot.py, dev_ops.py, oncall_schedule.py, gate_common.py; packaged into each zip next to
the handler) and by the gate's CodeBuild scripts (gate/report.py, codebuild/github_gate.py and the buildspecs' result
lines, which run this file as a command: `python3 gate_messages.py <key> name=value …`; embedded into each build by
Terraform from modules/stack/lambda/).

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
    "ops.checks.none": "none",
    "ops.checks.pending": "still running: {names}",
    "ops.checks.failed": "failed: {names}",
    "ops.checks.green": "green ({count})",
    "ops.checks.off": "not required (CI checks are off for this project: require_green_checks = false)",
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
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.gate.unknown": "Gate change: unknown (the versions could not be compared), the plan report will say.",
    "update.gate.yes": "Gate change: yes ({count} gate files), after the merge your local apply is needed.",
    "update.gate.no": "Gate change: no, apply with the button after the merge.",
    "update.image.unknown": "New image: probably (could not compare), after the apply I will ask to publish it.",
    "update.image.yes": "New image: yes, after the apply I will ask to publish dev-worker.",
    "update.image.no": "New image: no.",
    "update.announce": (
        "🧩 Template {template} {version} (now {current}) → {pr}: {url}\n{gate}\n{image}\n"
        "Waiting for CI, then the merge request. An expired request is repeated once a day; at once: ask the worker."
    ),
    "update.red": (
        "🔴 Template {version}, {pr}: checks failed on {sha} ({names}). "
        "I will not ask for the merge until they are green: {url}/checks"
    ),
    "update.merged": "✅ Template {version} is on main ({pr}). Requested terraform plan, the report comes separately.",
    "update.merged.gate": (
        "🔒 Gate change: there will be no Apply button, your local apply is needed from the root of the project "
        "repository:"
    ),
    "update.merged.gate_unknown": (
        "If the report names protected resources (🔒), apply locally from the root of the project repository:"
    ),
    "update.merged.no_gate": "The gate does not change: apply with the ✅ Apply button under the report.",
    "update.merged.untracked": (
        "I cannot see the apply (the module version is unknown), so I do not follow this release further."
    ),
    "update.merged.untracked_publish": (
        "I cannot see the apply (the module version is unknown), so I do not follow this release further; after the "
        "apply publish the image: ask the worker for dev-ops publish dev-worker."
    ),
    "update.merged.image": "After the apply I will see it myself and ask to publish the dev-worker image.",
    "update.merged.no_image": "The image did not change, nothing to publish. After the apply I will see it myself.",
    "update.done": "🏁 Template {version} is ready: {pr} merged, the infrastructure applied. The image did not change.",
    "update.done.published": (
        "🏁 Template {version} is ready: {pr} merged, the infrastructure applied, the dev-worker image published. "
        "After the publish one more plan came (the fast lane on the new image): apply it with the button if you have "
        "not yet."
    ),
    "update.rc.moved": (
        "the pre-release tag {version} was moved in the template to another commit ({recorded} → {sha}) after the "
        "checks"
    ),
    "update.rc.off_main": "the pre-release tag {version} points to commit {sha}, which is not on the template's main",
    "update.rc.restore": " If the tag is moved back to {recorded}, I will continue on my own.",
    "update.rc.merged": (
        "Do not run plan / apply of this version: the template with this tag is no longer the one that passed the "
        "checks. You can pin another template version in the project.{restore}"
    ),
    "update.rc.open": "You can close the PR without merging: the update continues with the next release.{restore}",
    "update.rc.stopped": "⛔ Template {version}: {what}. I stopped the update and send no more requests. {todo}",
    "update.failed": "⚠️ Template {version}: could not send {label}: {reason}. I will try again in an hour.",
    "update.label.merge": "the merge request for PR #{number}",
    "update.label.plan": "the terraform plan request",
    "update.label.publish": "the image publish request",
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
    "github.pr_not_open": "🔴 PR #{number}: not open, not merging",
    "github.pr_not_main": "🔴 PR #{number}: not into main or from a fork, not merging",
    "github.pr_moved": "🔴 PR #{number}: pushed to after the request ({head} ≠ {sha}), not merging",
    "github.pr_checks": "🔴 PR #{number}: checks are not green ({names}), not merging",
    "github.checks_none": "none",
    "github.merged": "✅ PR #{number} merged into main (squash {sha}): «{title}»",
    "github.merged_anyway": (
        "✅ PR #{number} merged into main ({sha}): GitHub answered {status}, but main has exactly the approved content "
        "«{title}»"
    ),
    "github.merged_anyway_open": "; the PR stayed open: close it by hand",
    "github.merge_failed": "🔴 PR #{number}: GitHub did not merge ({status}: {message})",
    "github.release_bad_input": "🔴 Release: wrong version or commit",
    "github.release_tag_exists": "🔴 Release: the tag v{version} already exists",
    "github.release_not_main": "🔴 Release: commit {sha} is not on main",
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
    "ops.checks.none": "перевірок нема",
    "ops.checks.pending": "ще йдуть: {names}",
    "ops.checks.failed": "впали: {names}",
    "ops.checks.green": "зелені ({count})",
    "ops.checks.off": "не вимагаються (CI-перевірки вимкнено налаштуванням проєкту require_green_checks = false)",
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
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.gate.unknown": "Зміна гейта: невідомо (не вдалося порівняти версії), скаже звіт плану.",
    "update.gate.yes": "Зміна гейта: так (файлів гейта: {count}), після мерджу потрібен твій локальний apply.",
    "update.gate.no": "Зміна гейта: ні, після мерджу apply кнопкою.",
    "update.image.unknown": "Новий образ: мабуть (не вдалося порівняти), після apply попрошу опублікувати.",
    "update.image.yes": "Новий образ: так, після apply попрошу опублікувати dev-worker.",
    "update.image.no": "Новий образ: ні.",
    "update.announce": (
        "🧩 Шаблон {template} {version} (зараз {current}) → {pr}: {url}\n{gate}\n{image}\n"
        "Чекаю CI, далі запит на мердж. Протермінований запит повторю раз на добу; одразу — попроси воркера."
    ),
    "update.red": (
        "🔴 Шаблон {version}, {pr}: перевірки впали на {sha} ({names}). "
        "Мердж не прошу, доки не позеленіють: {url}/checks"
    ),
    "update.merged": "✅ Шаблон {version} у main ({pr}). Запросив terraform plan, звіт прийде окремо.",
    "update.merged.gate": (
        "🔒 Зміна гейта: кнопки Apply не буде, потрібен твій локальний apply з кореня репозиторію проєкту:"
    ),
    "update.merged.gate_unknown": (
        "Якщо звіт скаже про захищені ресурси (🔒), застосуй локально з кореня репозиторію проєкту:"
    ),
    "update.merged.no_gate": "Гейт не змінюється: застосуй кнопкою ✅ Apply під звітом.",
    "update.merged.untracked": "Застосування я не бачу (версія модуля невідома), тож далі цей реліз не веду.",
    "update.merged.untracked_publish": (
        "Застосування я не бачу (версія модуля невідома), тож далі цей реліз не веду; після apply опублікуй образ: "
        "попроси воркера dev-ops publish dev-worker."
    ),
    "update.merged.image": "Після apply я сам це побачу й попрошу опублікувати образ dev-worker.",
    "update.merged.no_image": "Образ не змінився, публікувати не треба. Після apply я сам це побачу.",
    "update.done": "🏁 Шаблон {version} готовий: {pr} змерджено, інфраструктуру застосовано. Образ не змінювався.",
    "update.done.published": (
        "🏁 Шаблон {version} готовий: {pr} змерджено, інфраструктуру застосовано, образ dev-worker опубліковано. "
        "Після публікації прийшов ще один план (fast lane на новому образі): застосуй його кнопкою, якщо ще ні."
    ),
    "update.rc.moved": (
        "тег пре-релізу {version} у шаблоні перенесли на інший коміт ({recorded} → {sha}) уже після перевірок"
    ),
    "update.rc.off_main": "тег пре-релізу {version} вказує на коміт {sha}, якого немає в main шаблону",
    "update.rc.restore": " Якщо тег повернуть на {recorded}, продовжу сам.",
    "update.rc.merged": (
        "Не запускай plan / apply цієї версії: шаблон з цим тегом уже не той, що пройшов перевірки. Можна "
        "закріпити в проєкті іншу версію шаблону.{restore}"
    ),
    "update.rc.open": "Можна закрити PR без мерджу: оновлення продовжиться з наступним релізом.{restore}",
    "update.rc.stopped": "⛔ Шаблон {version}: {what}. Оновлення зупинив, запитів більше не надсилаю. {todo}",
    "update.failed": "⚠️ Шаблон {version}: не вдалося надіслати {label}: {reason}. Спробую знову за годину.",
    "update.label.merge": "запит на мердж PR #{number}",
    "update.label.plan": "запит на terraform plan",
    "update.label.publish": "запит на публікацію образу",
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
    "github.pr_not_open": "🔴 PR #{number}: не відкритий, не мерджу",
    "github.pr_not_main": "🔴 PR #{number}: не в main або з форка, не мерджу",
    "github.pr_moved": "🔴 PR #{number}: після запиту в гілку допушили ({head} ≠ {sha}), не мерджу",
    "github.pr_checks": "🔴 PR #{number}: перевірки не зелені ({names}), не мерджу",
    "github.checks_none": "нема",
    "github.merged": "✅ PR #{number} змерджено в main (squash {sha}): «{title}»",
    "github.merged_anyway": (
        "✅ PR #{number} змерджено в main ({sha}): GitHub відповів {status}, але на main саме схвалений вміст «{title}»"
    ),
    "github.merged_anyway_open": "; PR лишився відкритим: закрий його вручну",
    "github.merge_failed": "🔴 PR #{number}: GitHub не змерджив ({status}: {message})",
    "github.release_bad_input": "🔴 Реліз: неправильна версія або коміт",
    "github.release_tag_exists": "🔴 Реліз: тег v{version} уже існує",
    "github.release_not_main": "🔴 Реліз: коміт {sha} не з main",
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
    "ops.checks.none": "brak sprawdzeń",
    "ops.checks.pending": "jeszcze trwają: {names}",
    "ops.checks.failed": "nie przeszły: {names}",
    "ops.checks.green": "zielone ({count})",
    "ops.checks.off": "nie są wymagane (sprawdzenia CI wyłączone ustawieniem projektu require_green_checks = false)",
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
    # ------------------------------------------------------------------ the scheduler: template updates
    "update.gate.unknown": "Zmiana bramki: nie wiadomo (nie udało się porównać wersji), powie raport planu.",
    "update.gate.yes": "Zmiana bramki: tak (plików bramki: {count}), po merge'u potrzebny twój lokalny apply.",
    "update.gate.no": "Zmiana bramki: nie, po merge'u apply przyciskiem.",
    "update.image.unknown": "Nowy obraz: chyba tak (nie udało się porównać), po apply poproszę o publikację.",
    "update.image.yes": "Nowy obraz: tak, po apply poproszę o publikację dev-worker.",
    "update.image.no": "Nowy obraz: nie.",
    "update.announce": (
        "🧩 Szablon {template} {version} (teraz {current}) → {pr}: {url}\n{gate}\n{image}\n"
        "Czekam na CI, potem prośba o merge. Wygasłą prośbę ponowię raz na dobę; od razu: poproś workera."
    ),
    "update.red": (
        "🔴 Szablon {version}, {pr}: sprawdzenia nie przeszły na {sha} ({names}). "
        "Nie proszę o merge, dopóki nie będą zielone: {url}/checks"
    ),
    "update.merged": "✅ Szablon {version} w main ({pr}). Poprosiłem o terraform plan, raport przyjdzie osobno.",
    "update.merged.gate": (
        "🔒 Zmiana bramki: przycisku Apply nie będzie, potrzebny twój lokalny apply z katalogu głównego repozytorium projektu:"
    ),
    "update.merged.gate_unknown": (
        "Jeśli raport wskaże chronione zasoby (🔒), zastosuj lokalnie z katalogu głównego repozytorium projektu:"
    ),
    "update.merged.no_gate": "Bramka się nie zmienia: zastosuj przyciskiem ✅ Apply pod raportem.",
    "update.merged.untracked": "Nie widzę zastosowania (wersja modułu nieznana), więc dalej tego wydania nie prowadzę.",
    "update.merged.untracked_publish": (
        "Nie widzę zastosowania (wersja modułu nieznana), więc dalej tego wydania nie prowadzę; po apply opublikuj "
        "obraz: poproś workera o dev-ops publish dev-worker."
    ),
    "update.merged.image": "Po apply sam to zobaczę i poproszę o publikację obrazu dev-worker.",
    "update.merged.no_image": "Obraz się nie zmienił, publikować nie trzeba. Po apply sam to zobaczę.",
    "update.done": "🏁 Szablon {version} gotowy: {pr} zmergowany, infrastruktura zastosowana. Obraz się nie zmienił.",
    "update.done.published": (
        "🏁 Szablon {version} gotowy: {pr} zmergowany, infrastruktura zastosowana, obraz dev-worker opublikowany. "
        "Po publikacji przyszedł jeszcze jeden plan (fast lane na nowym obrazie): zastosuj go przyciskiem, jeśli jeszcze nie."
    ),
    "update.rc.moved": (
        "tag przedwydania {version} w szablonie przeniesiono na inny commit ({recorded} → {sha}) już po sprawdzeniach"
    ),
    "update.rc.off_main": "tag przedwydania {version} wskazuje na commit {sha}, którego nie ma w main szablonu",
    "update.rc.restore": " Jeśli tag wróci na {recorded}, będę kontynuować sam.",
    "update.rc.merged": (
        "Nie uruchamiaj plan / apply tej wersji: szablon z tym tagiem to już nie ten, który przeszedł sprawdzenia. "
        "Możesz przypiąć w projekcie inną wersję szablonu.{restore}"
    ),
    "update.rc.open": "Możesz zamknąć PR bez merge'a: aktualizacja ruszy z następnym wydaniem.{restore}",
    "update.rc.stopped": "⛔ Szablon {version}: {what}. Aktualizację zatrzymałem, więcej próśb nie wysyłam. {todo}",
    "update.failed": "⚠️ Szablon {version}: nie udało się wysłać: {label}: {reason}. Spróbuję znowu za godzinę.",
    "update.label.merge": "prośba o merge PR #{number}",
    "update.label.plan": "prośba o terraform plan",
    "update.label.publish": "prośba o publikację obrazu",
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
    "github.pr_not_open": "🔴 PR #{number}: nie jest otwarty, nie merguję",
    "github.pr_not_main": "🔴 PR #{number}: nie do main albo z forka, nie merguję",
    "github.pr_moved": "🔴 PR #{number}: po prośbie do gałęzi coś dopchnięto ({head} ≠ {sha}), nie merguję",
    "github.pr_checks": "🔴 PR #{number}: sprawdzenia nie są zielone ({names}), nie merguję",
    "github.checks_none": "brak",
    "github.merged": "✅ PR #{number} zmergowany do main (squash {sha}): „{title}”",
    "github.merged_anyway": (
        "✅ PR #{number} zmergowany do main ({sha}): GitHub odpowiedział {status}, ale w main jest właśnie "
        "zatwierdzona treść „{title}”"
    ),
    "github.merged_anyway_open": "; PR został otwarty: zamknij go ręcznie",
    "github.merge_failed": "🔴 PR #{number}: GitHub nie zmergował ({status}: {message})",
    "github.release_bad_input": "🔴 Wydanie: nieprawidłowa wersja lub commit",
    "github.release_tag_exists": "🔴 Wydanie: tag v{version} już istnieje",
    "github.release_not_main": "🔴 Wydanie: commit {sha} nie jest z main",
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
    language (the scheduler's merged message, tf-plan's report of a plan that touches the gate). layer_script: the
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
