#!/usr/bin/env node
/**
 * The worker's `schedule` command for recurring series (schedule.sh calls it; docs/DEV_WORKER.md, "Scheduled tasks").
 * Same records and rules as the fast lane's tools (scheduled-tasks.mjs, recurrence.mjs), conditional writes through
 * s3-objects.mjs. A new series and a change of one wait for the owner's ✅: dev-bot sees the draft or the change within
 * a minute and the fast lane sends the owner the rule with the buttons (it also shows in /scheduled with ✅ / ✖️).
 *
 *   node schedule-cli.mjs add "<task>" '<repeat JSON>'   draft series (freq, interval, byWeekday, byMonthDay, time,
 *                                                        start, until, count; daily at most often)
 *   node schedule-cli.mjs list                           one-off tasks and series
 *   node schedule-cli.mjs skip|pause|resume <id>
 *   node schedule-cli.mjs unskip <id> [YYYY-MM-DD]           bring back a skipped occurrence (default: the nearest ahead)
 *   node schedule-cli.mjs update <id> [--text "<task>"] [--repeat '<partial repeat JSON>']
 */
import { S3Client } from '@aws-sdk/client-s3';
import { createS3Objects } from './s3-objects.mjs';
import { describeRule } from './recurrence.mjs';
import {
  DEFAULT_TIME_ZONE,
  MAX_SERIES,
  changeSeries,
  describeSeries,
  describeTask,
  draftExpired,
  isSeries,
  localWhen,
  newSeriesDraft,
  pauseSeries,
  readScheduled,
  resumeSeries,
  scheduledKey,
  seriesInUse,
  skipNext,
  unskipSeries,
  updateSeries,
  validTaskId,
} from './scheduled-tasks.mjs';
import { resolveSettings, SETTINGS_KEY } from './settings.mjs';

const META_KEY = 'state/meta.json';

/** The owner's working time zone (state/settings.json shared.timeZone, the old meta.json as a fallback). */
async function ownerZone(store) {
  try {
    const [own, meta] = await Promise.all([store.getJson(SETTINGS_KEY), store.getJson(META_KEY)]);
    return resolveSettings(own, meta).shared.timeZone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON: ${text}`);
  }
}

/** Run one command; returns the text to print. Exported for tests (`store` = s3-objects.mjs interface). */
export async function run(argv, { store, now = () => Date.now() }) {
  const [command, ...args] = argv;
  const zone = await ownerZone(store);
  const idOf = (value) => {
    const id = validTaskId(value);
    if (!id) throw new Error(`invalid id: ${value ?? ''}`);
    return id;
  };
  const outcome = (result, done) => {
    if (result.error) throw new Error(result.error);
    return done(result);
  };
  switch (command) {
    case 'add': {
      const [text, repeatJson] = args;
      if (!text || !repeatJson) throw new Error('usage: add "<task>" \'<repeat JSON>\'');
      const records = await readScheduled(store);
      if (seriesInUse(records, now()) >= MAX_SERIES)
        throw new Error(`the owner already has ${MAX_SERIES} series (the limit)`);
      const { record, error } = newSeriesDraft(
        { repeat: parseJson(repeatJson, 'repeat'), text },
        { now: now(), zone }
      );
      if (error) throw new Error(error);
      await store.putObject(scheduledKey(record.id), JSON.stringify(record), {
        ifNoneMatch: '*',
      });
      return `draft series ${record.id}: ${describeRule(record.repeat)} (${zone}). It runs only after the owner's ✅: dev-bot sends the owner the rule with ✅ Створити / ✖️ Скасувати within a minute. Tell the owner to confirm it.`;
    }
    case 'list': {
      const records = (await readScheduled(store)).filter((record) =>
        isSeries(record) ? !draftExpired(record, now()) : record.dueAt
      );
      if (!records.length) return 'no scheduled tasks';
      return records
        .map((record) =>
          isSeries(record) ? describeSeries(record, zone, now()) : describeTask(record)
        )
        .join('\n');
    }
    case 'skip': {
      const id = idOf(args[0]);
      const result = await changeSeries(store, id, (record) => {
        const out = skipNext(record, now(), zone);
        return out.finished ? { ...out, delete: true } : out;
      });
      return outcome(result, (r) =>
        r.deleted
          ? `skipped ${r.skipped}; no occurrence left, the series was removed`
          : `skipped ${r.skipped}; next ${r.record.dueAt} (${localWhen(r.record.dueAt, zone)} ${zone})`
      );
    }
    case 'unskip': {
      // Bring back a skipped occurrence: a date (YYYY-MM-DD) or the nearest skipped one still ahead
      const id = idOf(args[0]);
      const result = await changeSeries(store, id, (record) =>
        unskipSeries(record, { date: args[1] }, now(), zone)
      );
      return outcome(result, (r) =>
        r.record.state === 'active' && r.record.dueAt
          ? `brought back ${r.restored}; next ${r.record.dueAt} (${localWhen(r.record.dueAt, zone)} ${zone})`
          : `brought back ${r.restored} (the series is ${r.record.state})`
      );
    }
    case 'pause': {
      const id = idOf(args[0]);
      return outcome(await changeSeries(store, id, pauseSeries), () => `paused ${id}`);
    }
    case 'resume': {
      const id = idOf(args[0]);
      const result = await changeSeries(store, id, (record) => resumeSeries(record, now(), zone));
      return outcome(
        result,
        (r) => `resumed ${id}; next ${r.record.dueAt} (${localWhen(r.record.dueAt, zone)} ${zone})`
      );
    }
    case 'update': {
      const id = idOf(args[0]);
      let text;
      let repeat;
      for (let i = 1; i < args.length; i += 2) {
        if (args[i] === '--text') text = args[i + 1];
        else if (args[i] === '--repeat') repeat = parseJson(args[i + 1] ?? '', 'repeat');
        else throw new Error(`unknown option ${args[i]}`);
      }
      const result = await changeSeries(store, id, (record) =>
        updateSeries(record, { text, repeat }, now(), zone)
      );
      return outcome(
        result,
        () =>
          `the change of ${id} waits for the owner's ✅: dev-bot has the fast lane send the owner the new rule with the buttons within a minute (also in /scheduled); the series runs as before until then. Tell the owner to confirm it.`
      );
    }
    default:
      throw new Error(
        'usage: add | list | skip | unskip | pause | resume | update (see schedule.sh)'
      );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = createS3Objects({
    bucket: process.env.STATE_BUCKET,
    client: new S3Client({ region: process.env.AWS_REGION ?? 'eu-central-1' }),
  });
  run(process.argv.slice(2), { store })
    .then((text) => console.log(text))
    .catch((error) => {
      console.error(`schedule: ${error.message}`);
      process.exit(1);
    });
}
