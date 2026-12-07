import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { Clock } from '../../core/Clock';
import { Translator } from '../../i18n/Translator';
import { describeRule } from '../../utils/Recurrence';
import { describeTask } from '../../utils/schedule/OneOffTasks';
import {
  DEFAULT_TIME_ZONE,
  isSeries,
  scheduledKey,
  validTaskId,
} from '../../utils/schedule/ScheduledRecords';
import { describeSeries, localWhen } from '../../utils/schedule/ScheduledText';
import {
  MAX_SERIES,
  draftExpired,
  newSeriesDraft,
  pauseSeries,
  resumeSeries,
  seriesInUse,
  skipNext,
  unskipSeries,
  updateSeries,
} from '../../utils/schedule/SeriesLifecycle';
import { SETTINGS_KEY, resolveSettings } from '../../utils/Settings';
import type { MetaFile, SettingsFile } from '../../types/settings';
import type { SeriesChange, SeriesChangeResult } from '../../types/scheduled';
import { ScheduledTaskStore } from './ScheduledTaskStore';

const META_KEY = 'state/meta.json';

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON: ${text}`);
  }
}

/**
 * The `schedule` command of the worker's image (schedule.sh hands its series commands here): draft a recurring series
 * (it runs only after the owner's ✅), list the scheduled tasks, skip / unskip / pause / resume / update a series. The
 * answers are for Claude (English); a refused command throws with the reason.
 */
@injectable()
export class ScheduleCommand {
  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** The owner's working time zone (state/settings.json shared.timeZone, the old meta.json as a fallback). */
  private async ownerZone(): Promise<string> {
    try {
      const [own, meta] = await Promise.all([
        this.store.getJson<SettingsFile>(SETTINGS_KEY),
        this.store.getJson<MetaFile>(META_KEY),
      ]);
      return resolveSettings(own, meta).shared.timeZone;
    } catch {
      return DEFAULT_TIME_ZONE;
    }
  }

  /** Run one command; returns the text to print. */
  public async run(argv: string[]): Promise<string> {
    const [command, ...args] = argv;
    const now = (): number => this.clock.now();
    const zone = await this.ownerZone();
    const idOf = (value: string | undefined): string => {
      const id = validTaskId(value);
      if (!id) throw new Error(`invalid id: ${value ?? ''}`);
      return id;
    };
    const outcome = (
      result: SeriesChangeResult,
      done: (r: SeriesChangeResult) => string
    ): string => {
      if (result.error) throw new Error(result.error);
      return done(result);
    };
    const change = (id: string, fn: (record: never) => SeriesChange): Promise<SeriesChangeResult> =>
      this.scheduled.changeSeries(id, fn as never);
    switch (command) {
      case 'add': {
        const [text, repeatJson] = args;
        if (!text || !repeatJson) throw new Error('usage: add "<task>" \'<repeat JSON>\'');
        const records = await this.scheduled.readAll();
        if (seriesInUse(records, now()) >= MAX_SERIES)
          throw new Error(`the owner already has ${MAX_SERIES} series (the limit)`);
        const { record, error } = newSeriesDraft(
          { repeat: parseJson(repeatJson, 'repeat') as never, text },
          { now: now(), zone }
        );
        if (error || !record) throw new Error(error ?? 'no series');
        await this.store.put(scheduledKey(record.id), JSON.stringify(record), { ifNoneMatch: '*' });
        return `draft series ${record.id}: ${describeRule(this.i18n, record.repeat as never)} (${zone}). It runs only after the owner's ✅: dev-bot sends the owner the rule with the ✅ / ✖️ buttons within a minute. Tell the owner to confirm it.`;
      }
      case 'list': {
        const records = (await this.scheduled.readAll()).filter((record) =>
          isSeries(record) ? !draftExpired(record, now()) : record.dueAt
        );
        if (!records.length) return 'no scheduled tasks';
        return records
          .map((record) =>
            isSeries(record)
              ? describeSeries(this.i18n, record, zone, now())
              : describeTask(this.i18n, record)
          )
          .join('\n');
      }
      case 'skip': {
        const id = idOf(args[0]);
        const result = await change(id, (record) => {
          const out = skipNext(record, now(), zone);
          return out.finished ? { ...out, delete: true } : out;
        });
        return outcome(result, (r) =>
          r.deleted
            ? `skipped ${r.skipped}; no occurrence left, the series was removed`
            : `skipped ${r.skipped}; next ${r.record?.dueAt} (${localWhen(this.i18n, String(r.record?.dueAt), zone)} ${zone})`
        );
      }
      case 'unskip': {
        // Bring back a skipped occurrence: a date (YYYY-MM-DD) or the nearest skipped one still ahead
        const id = idOf(args[0]);
        const result = await change(id, (record) =>
          unskipSeries(record, { date: args[1] }, now(), zone)
        );
        return outcome(result, (r) =>
          r.record?.state === 'active' && r.record.dueAt
            ? `brought back ${r.restored}; next ${r.record.dueAt} (${localWhen(this.i18n, r.record.dueAt, zone)} ${zone})`
            : `brought back ${r.restored} (the series is ${r.record?.state})`
        );
      }
      case 'pause': {
        const id = idOf(args[0]);
        return outcome(await change(id, pauseSeries as never), () => `paused ${id}`);
      }
      case 'resume': {
        const id = idOf(args[0]);
        const result = await change(id, (record) => resumeSeries(record, now(), zone));
        return outcome(
          result,
          (r) =>
            `resumed ${id}; next ${r.record?.dueAt} (${localWhen(this.i18n, String(r.record?.dueAt), zone)} ${zone})`
        );
      }
      case 'update': {
        const id = idOf(args[0]);
        let text: string | undefined;
        let repeat: unknown;
        for (let i = 1; i < args.length; i += 2) {
          if (args[i] === '--text') text = args[i + 1];
          else if (args[i] === '--repeat') repeat = parseJson(args[i + 1] ?? '', 'repeat');
          else throw new Error(`unknown option ${args[i]}`);
        }
        const result = await change(id, (record) =>
          updateSeries(record, { text, repeat: repeat as never }, now(), zone)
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
}
