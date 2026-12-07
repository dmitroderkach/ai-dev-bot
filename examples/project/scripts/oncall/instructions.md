The run's checks are the project's own (scripts/oncall/project-checks.sh): each is one shell command, run against
the project's main branch; a failed one is why this run reports.

### Inputs

- `oncall/results-summary.json`: `total`, `passed` (the commands that passed) and `failed`, each failed check with its
  `command`, its `exit` status and the last lines of its output (`error`).
- `oncall/checks/<n>.log`: the whole output of check `<n>`, in the order of the commands.
- `oncall/fallback.txt`: the failed checks' last lines (what the message shows if you produce nothing).

### What to do

1. For each failed check: read its log, find the most likely cause in the code with the decisive evidence (file:line,
   the log line), and classify it: a regression of the code, a flaky check, or an outside change (a dependency, a
   service the check talks to, the runner). Several checks failing the same way are one finding.
2. Say what to do next for each: nothing, watch, re-run, or a concrete fix the dev worker could take.

### The message

- First line: the verdict (🔴 regression, 🟡 flaky or outside change, 🟢 all good), its words in {{LANGUAGE}}.
- Then one short item per finding: which check, what happened, the cause with its evidence, what to do. Usually 400 to
  1200 characters, never more than 3000.
