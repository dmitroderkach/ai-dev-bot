import { Config } from '../../../core/Config';
import { Translator } from '../../../i18n/Translator';
import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { MODES, VOICE_MODELS } from '../../../constants/chat';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import type { PinnedStatusSource } from '../../../services/chat/PinnedStatus';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import { GeminiSpeechBudget } from '../../../services/voice/GeminiSpeechBudget';
import { VoiceService } from '../../../services/VoiceService';
import { countScheduled } from '../../../utils/schedule/ScheduledRecords';
import { budgetLevel } from '../../../utils/voice/SpeechBudget';
import { SETTINGS_KEY, contextWindow, resolveSettings } from '../../../utils/Settings';
import {
  IMAGE_VERSION_ENV,
  STATUS_KEY,
  mergeStatus,
  renderStatus,
  taskLabel,
  type LaneFigures,
  type StatusRecord,
} from '../../../utils/state/StatusView';
import type { SettingsFile } from '../../../types/settings';
import { RateLimits } from '../turns/RateLimits';
import { WorkerSettings } from '../settings/WorkerSettings';
import { WorkerState } from '../session/WorkerState';

/**
 * The worker's side of the pinned status (one message for both lanes, rendered from state/status.json): its figures
 * and the shared ones are written to the record first, so the message also shows the fast lane's last known figures.
 * The pinned message's id is shared with the fast lane (refreshed from the record on every update).
 */
@injectable()
export class WorkerStatus implements PinnedStatusSource {
  private statusMessageId: number | null = null;
  /** When this worker went to sleep (the pinned status shows it). */
  private sleepingSince: string | null = null;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(GeminiSpeechBudget) private readonly speechBudget: GeminiSpeechBudget,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(StateStore) private readonly store: StateStore,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) private readonly config: Config,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  public messageId(): number | null {
    return this.statusMessageId;
  }

  public setMessageId(id: number | null): void {
    this.statusMessageId = id ?? null;
  }

  public async persist(): Promise<void> {
    await this.store.updateJson<StatusRecord & Record<string, unknown>>(STATUS_KEY, {
      statusMessageId: this.statusMessageId,
    });
  }

  public stopping(): boolean {
    return this.state.stopping;
  }

  private read<T>(reason: string, action: () => Promise<T>): Promise<T | undefined> {
    return this.bestEffort.run({ reason, service: 'S3', operation: 'getObject' }, action);
  }

  public async body({ sleeping }: { sleeping: boolean }): Promise<string> {
    const { state, settings } = this;
    const windows =
      (await this.bestEffort.run(
        { reason: 'plan windows', service: 'Claude', operation: 'usage' },
        () => this.limits.planWindows()
      )) ?? {};
    const usage = await this.read('speech usage', () => this.speechBudget.speechUsage());
    const spend =
      !usage || budgetLevel(usage) === 'none'
        ? undefined
        : `$${Number(usage.usd).toFixed(2)}/${Number(usage.budget)}`;
    let ctx: number | null = null;
    let window = null;
    let runningModel: string | undefined;
    if (!sleeping) {
      const contextUsage = await settings.contextUsage();
      runningModel = contextUsage?.model;
      if (contextUsage) ctx = contextUsage.percentage;
      window = contextWindow(contextUsage);
    }
    if (sleeping) this.sleepingSince ??= new Date().toISOString();
    const { oneOff: scheduled, series } = countScheduled(
      (await this.read('scheduled tasks', () => this.scheduled.readAll())) ?? []
    );
    // Still starting (before the restore): the stored settings, not this process's defaults
    const stored =
      state.workerState === 'starting' && !sleeping
        ? resolveSettings(
            (await this.read('settings.json', () =>
              this.store.getJson<SettingsFile>(SETTINGS_KEY)
            )) ?? null,
            null,
            { workerModel: settings.workerModel }
          ).worker
        : null;
    // Candidate mode (dev-bot passes the candidate's tag at the start): the pinned status shows 🧪. The version of the
    // image this worker runs: the status's bottom line (the platform version is the fast lane's: this task keeps the
    // environment it was started with)
    const tag = this.config.string('CANDIDATE_TAG', '');
    const version = this.config.string(IMAGE_VERSION_ENV);
    const own: LaneFigures = {
      ...(tag ? { candidate: tag } : {}),
      ...(version ? { version } : {}),
    };
    const figures: LaneFigures = stored
      ? { state: 'starting', since: state.startingSince, ...stored, ctx: null, ...own }
      : {
          ...own,
          state: sleeping ? 'stopped' : state.turn ? 'busy' : 'running',
          ...(sleeping ? { since: this.sleepingSince ?? undefined } : {}),
          task: state.turn && !sleeping ? taskLabel(state.turnPurpose) : null,
          mode: settings.currentMode(),
          model: settings.modelName(),
          ...(runningModel
            ? { runningModel: { set: settings.modelName(), id: runningModel, version } }
            : {}),
          effort: state.meta?.effort ?? null,
          ctx,
          // The auto-compact window set (null: auto) and the one in force in the live session
          autoCompactWindow: settings.workerAutoCompact(),
          ctxWindow: window?.window ?? null,
          ctxWindowSource: window?.source ?? null,
          ctxThreshold: window?.threshold ?? null,
        };
    const shared = {
      windows: Object.keys(windows).length ? windows : undefined,
      speech: spend,
      voice: {
        mode: this.voice.voiceMode(),
        model: this.voice.voiceModel(),
        name: this.voice.voiceName(),
      },
      timeZone: this.zone.get(),
      scheduled,
      series,
    };
    const merged = await this.bestEffort.run(
      { reason: 'status record', service: 'S3', operation: 'updateJson' },
      () =>
        this.store.updateJson<StatusRecord & Record<string, unknown>>(
          STATUS_KEY,
          (current) =>
            mergeStatus(current, { lane: 'worker', figures, shared }) as StatusRecord &
              Record<string, unknown>
        )
    );
    const record: StatusRecord = merged ?? mergeStatus(null, { lane: 'worker', figures, shared });
    // The pinned message either lane made last (meta.json's id until the record has one)
    this.statusMessageId =
      record?.statusMessageId ?? this.statusMessageId ?? state.meta?.statusMessageId ?? null;
    // The auto-compact windows set, from settings.json (the source of truth)
    const file = await this.read('settings.json', () =>
      this.store.getJson<SettingsFile>(SETTINGS_KEY)
    );
    const set =
      file === undefined
        ? null
        : resolveSettings(file, null, { workerModel: settings.workerModel });
    return renderStatus(this.i18n, record, {
      timeZone: this.zone.get(),
      modes: MODES,
      voiceModels: VOICE_MODELS,
      ...(set
        ? {
            autoCompactSet: {
              worker: set.worker.autoCompactWindow,
              fastLane: set.fastLane.autoCompactWindow,
            },
          }
        : {}),
    });
  }
}
