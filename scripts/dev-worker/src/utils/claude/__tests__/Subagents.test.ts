/** Cases of the subagent helpers (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isSubagentStart, withoutRepeated } from '../Subagents';

test("after a subagent finished in the owner's view, its message is not repeated", () => {
  const seen =
    'Read 5 files in scripts/claude-update. aws-invoke.mjs invokes a Lambda. report.mjs sends the report to Telegram.';
  // The pasted message goes, Claude's own words stay
  assert.equal(
    withoutRepeated(
      'The subagent finished.\n\nRead 5 files in scripts/claude-update. aws-invoke.mjs invokes a Lambda. report.mjs sends the report to Telegram.\n\nNext: a PR.',
      seen
    ),
    'The subagent finished.\n\nNext: a PR.'
  );
  // A list made of its sentences goes too; nothing left → ''
  assert.equal(
    withoutRepeated(
      '- aws-invoke.mjs invokes a Lambda\n\n- report.mjs sends the report to Telegram',
      seen
    ),
    ''
  );
  // Nothing seen: the answer as is
  assert.equal(withoutRepeated('All good', ''), 'All good');
});

test('isSubagentStart: Agent tool subagents and forks are listed by /agents; shells and workflows are not', () => {
  const start = (fields: Record<string, unknown>) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: 'a1',
    description: 'x',
    ...fields,
  });
  // A fork (subagent_type "fork", a local_agent task, often in its own worktree) like any subagent
  assert.equal(isSubagentStart(start({ task_type: 'local_agent', subagent_type: 'fork' })), true);
  assert.equal(isSubagentStart(start({ subagent_type: 'fork' })), true);
  assert.equal(
    isSubagentStart(start({ task_type: 'local_agent', subagent_type: 'general-purpose' })),
    true
  );
  assert.equal(isSubagentStart(start({ task_type: 'local_agent' })), true);
  assert.equal(isSubagentStart(start({ task_type: 'local_bash' })), false);
  assert.equal(isSubagentStart(start({ task_type: 'local_workflow' })), false);
  assert.equal(
    isSubagentStart({ type: 'system', subtype: 'task_notification', task_type: 'local_agent' }),
    false
  );
  assert.equal(isSubagentStart(null), false);
});
