import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { STATE_KEYS } from '../../../constants/state';
import { BestEffort } from '../../../core/BestEffort';
import { Translator } from '../../../i18n/Translator';
import type { IncomingMessage } from '../../../types/chat';
import type { ProgressRecord } from '../../../types/progress';
import type { ControlPatch, MetaFile, SettingsFile } from '../../../types/settings';
import { workerReachable } from '../../../utils/state/ProgressRecord';
import {
  controlText,
  resolveSettings,
  SETTINGS_KEY,
  settingsUpdate,
  validControl,
} from '../../../utils/Settings';
import { HandOverService } from '../tools/HandOverService';

/**
 * What the fast lane's commands know of the worker and the shared settings: the worker's records in the state bucket
 * (progress, meta, settings.json; unreadable counts as none), whether it is running, and what goes to it (a hand-over,
 * a setting as a control message).
 */
@injectable()
export class FastLaneWorkerLink {
  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** An object of the state bucket as JSON; an unreadable one counts as none (best effort). */
  public read<T>(key: string): Promise<T | null> {
    return this.bestEffort
      .run({ reason: `${key} read`, service: 'S3', operation: 'getObject' }, () =>
        this.store.getJson<T>(key)
      )
      .then((value) => value ?? null);
  }

  /** The worker's progress record (state/progress.json). */
  public progress(): Promise<ProgressRecord | null> {
    return this.read<ProgressRecord>(STATE_KEYS.PROGRESS);
  }

  /** The worker's meta.json (its own settings). */
  public meta(): Promise<MetaFile | null> {
    return this.read<MetaFile>(STATE_KEYS.META);
  }

  /** Running, busy or starting (it queues what comes before it is ready); a stale record is a worker that is gone. */
  public async workerRunning(): Promise<boolean> {
    return workerReachable(await this.progress());
  }

  /** The settings in force (settings.json over the worker's meta.json). */
  public async settings() {
    return resolveSettings(await this.read<SettingsFile>(SETTINGS_KEY), await this.meta());
  }

  /** A message handed over to the worker as is (dev-bot starts it unless `start: false`). */
  public toWorker(message: IncomingMessage, reason: string): Promise<string> {
    return this.handOver.handOverRaw(message, reason);
  }

  /** A setting of the running worker as a control message (its text is the same command, as a fallback). */
  public async sendControl(patch: Record<string, unknown>): Promise<void> {
    const control = validControl(patch);
    if (control)
      await this.toWorker(
        { text: controlText(control), control: control as Record<string, unknown> },
        this.i18n.t('commands.reasonSettings')
      );
  }

  /** A shared setting (time zone, voice): settings.json, and the running worker gets it at once. */
  public async setShared(patch: ControlPatch): Promise<void> {
    await this.store.updateJson<SettingsFile>(
      SETTINGS_KEY,
      settingsUpdate('s', patch as Record<string, unknown>)
    );
    if (await this.workerRunning()) await this.sendControl(patch as Record<string, unknown>);
  }
}
