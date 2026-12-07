import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { BestEffort } from '../../core/BestEffort';
import { Translator } from '../../i18n/Translator';
import type { MetaFile, SettingsFile } from '../../types/settings';
import type { ScheduledRecord, SeriesChange } from '../../types/scheduled';
import { seriesConfirmKeyboard } from '../../utils/schedule/ScheduledKeyboards';
import { isSeries, scheduledKey, validTaskId } from '../../utils/schedule/ScheduledRecords';
import { confirmationText } from '../../utils/schedule/ScheduledText';
import { draftExpired, seriesVersion } from '../../utils/schedule/SeriesLifecycle';
import { resolveSettings, SETTINGS_KEY } from '../../utils/Settings';
import { STATE_KEYS } from '../../constants/state';
import { escapeHtml } from '../../utils/telegram/TelegramFormat';
import { Chat } from '../chat/Chat';
import { ScheduledTaskStore } from './ScheduledTaskStore';

/**
 * The confirmation of a recurring series' draft or of a change waiting, with ✅ / ✖️ buttons: sent by the fast lane
 * right after schedule_add / schedule_update, and for a draft the worker wrote when dev-bot invokes the fast lane. The
 * record is marked `announcedAt` (dev-bot's tick then does not ask again) and `untrusted` when the turn read web or
 * log text; only the version shown is marked.
 */
@injectable()
export class SeriesConfirmations {
  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** The owner's working time zone (settings.json, the old meta.json; unreadable ones count as none). */
  public async timeZone(): Promise<string> {
    const read = <T>(key: string) =>
      this.bestEffort.run({ reason: 'settings read', service: 'S3', operation: 'getObject' }, () =>
        this.store.getJson<T>(key)
      );
    const [settings, meta] = await Promise.all([
      read<SettingsFile>(SETTINGS_KEY),
      read<MetaFile>(STATE_KEYS.META),
    ]);
    return resolveSettings(settings ?? null, meta ?? null).shared.timeZone;
  }

  /** Send the confirmation of series `id`; true when one was sent (a draft or a change waiting). */
  public async announce(
    id: string,
    { tainted = false }: { tainted?: boolean } = {}
  ): Promise<boolean> {
    const taskId = validTaskId(id);
    if (!taskId) return false;
    const record = await this.bestEffort.run(
      { reason: 'series record read', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<ScheduledRecord>(scheduledKey(taskId))
    );
    if (!record || !isSeries(record) || draftExpired(record, Date.now())) return false;
    if (record.state !== 'draft' && !record.pending) return false;
    const timeZone = await this.timeZone();
    const version = seriesVersion(record);
    await this.chat.sayHtml(
      escapeHtml(confirmationText(this.i18n, record, { zone: timeZone, tainted })),
      seriesConfirmKeyboard(this.i18n, taskId, { update: record.state !== 'draft', version })
    );
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const mark = <T extends { announcedAt?: string; untrusted?: boolean }>(part: T): T | null =>
      part.announcedAt && (part.untrusted || !tainted)
        ? null
        : {
            ...part,
            announcedAt: part.announcedAt ?? stamp,
            ...(tainted ? { untrusted: true } : {}),
          };
    const marked = (current: ScheduledRecord): SeriesChange | null => {
      if (seriesVersion(current) !== version) return null;
      if (current.state === 'draft' && !current.pending) {
        const next = mark(current);
        return next && { record: next };
      }
      const pending = current.pending && mark(current.pending);
      return pending ? { record: { ...current, pending } } : null;
    };
    if (marked(record))
      await this.bestEffort.run(
        { reason: 'series confirmation mark', service: 'S3', operation: 'putObject' },
        () =>
          this.scheduled.changeSeries(
            taskId,
            (current) => marked(current) ?? { error: 'nothing to mark' }
          )
      );
    return true;
  }
}
