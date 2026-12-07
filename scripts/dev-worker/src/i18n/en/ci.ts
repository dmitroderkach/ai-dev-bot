/** English: the Claude Code update reports (utils/workflows/ClaudeUpdateReport, services/ClaudeUpdateMergeRequest). Keys `ci.<name>`. */
export const ci = {
  'ci.unitTests': 'worker unit tests',
  'ci.sdkContract': 'SDK contract (live Claude)',
  'ci.workerEndToEnd': 'worker end to end',
  'ci.fastLane': 'fast lane (live Claude)',
  'ci.oncallCli': 'on-call CLI',
  'ci.checkRunGreen':
    '🔁 Check run: the version has not changed (Claude Code {cli}, SDK {sdk}), the tests are green, no PR needed.',
  'ci.checkRunRed':
    '🔴 Check run on the current version (Claude Code {cli}, SDK {sdk}): our integrations break. You can give it to the worker: “look into the run”.',
  'ci.updateBreaks':
    '🔴 Claude Code {cli} (SDK {sdk}) breaks our integrations: staying on {fromCli} / {fromSdk}. You can give it to the worker: “look into the run”.',
  'ci.prNotOpened':
    '🆕 Claude Code {cli} (SDK {sdk}): the tests are green, but the PR could not be opened ({outcome}).',
  'ci.prReadyProject':
    '🆕 Claude Code {cli} (SDK {sdk}): the tests are green, the PR is ready. Once its checks pass, a merge request comes (✅ / 🚫); after the merge, a button to publish the worker image.\n{url}',
  'ci.prReadyTemplate':
    '🆕 Claude Code {cli} (SDK {sdk}) in the template: the tests are green, the PR is ready. After the merge publish a template release, then subscribed projects get an update PR.\n{url}',
  'ci.checksFailed':
    '🔴 Claude Code update: the checks of PR #{number} failed ({failed}), no merge request. You can give it to the worker: “look into PR #{number}”.\n{url}',
  'ci.checksTimedOut':
    '⏳ Claude Code update: the checks of PR #{number} did not finish in {minutes} min ({pending}), no merge request. You can give it to the worker: “merge request for PR #{number}”.\n{url}',
  'ci.noChecks': 'no checks',
  'ci.mergeRequestFailed':
    '⚠️ Claude Code update: dev-ops did not send the merge request for PR #{number}: {error}\n{url}',
} as const;
