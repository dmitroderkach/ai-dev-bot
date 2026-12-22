import { Config } from '../../../core/Config';
import { Translator } from '../../../i18n/Translator';
import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { MODES, VOICE_MODELS } from '../../../constants/chat';
import { STATE_KEYS } from '../../../constants/state';
import { BestEffort } from '../../../core/BestEffort';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { PinnedStatusSource } from '../../../services/chat/PinnedStatus';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import { GeminiSpeechBudget } from '../../../services/voice/GeminiSpeechBudget';
import { VoiceService } from '../../../services/VoiceService';
import type { ProgressRecord } from '../../../types/progress';
import type { MetaFile, SettingsFile } from '../../../types/settings';
import { countScheduled } from '../../../utils/schedule/ScheduledRecords';
import { contextWindow, resolveSettings, SETTINGS_KEY } from '../../../utils/Settings';
import {
  IMAGE_VERSION_ENV,
  mergeStatus,
  PLATFORM_VERSION_ENV,
  renderStatus,
  STATUS_KEY,
  workerView,
  type LaneFigures,
  type SharedFigures,
  type StatusRecord,
} from '../../../utils/state/StatusView';
import { FastLaneSession } from '../session/FastLaneSession';
import { FastLaneState } from '../session/FastLaneState';

/**
 * The pinned status as the fast lane writes it: this lane's figures and the shared ones go to state/status.json, the
 * message shows the worker's last known figures too (its state from its progress record, its settings from
 * state/settings.json while it sleeps).
 */
@injectable()
export class FastLaneStatus implements PinnedStatusSource {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(GeminiSpeechBudget) private readonly speechBudget: GeminiSpeechBudget,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) private readonly config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneStatus');
  }

  private read<T>(key: string, reason: string): Promise<T | null> {
    return this.bestEffort
      .run({ reason, service: 'S3', operation: 'getObject' }, () => this.store.getJson<T>(key))
      .then((value) => value ?? null);
  }

  public messageId(): number | null {
    return this.state.statusMessageId;
  }

  public setMessageId(id: number | null): void {
    this.state.statusMessageId = id ?? null;
  }

  public async persist(): Promise<void> {
    await this.store.updateJson<StatusRecord & Record<string, unknown>>(STATUS_KEY, {
      statusMessageId: this.state.statusMessageId,
    });
  }

  public async body(): Promise<string> {
    const state = this.state;
    const settings = state.settings;
    const contextUsage = await this.session.contextUsage();
    const usage = await this.bestEffort.run(
      { reason: 'speech budget read', service: 'S3', operation: 'getObject' },
      () => this.speechBudget.speechUsage()
    );
    const records = await this.bestEffort.run(
      { reason: 'scheduled tasks read', service: 'S3', operation: 'listObjects' },
      () => this.scheduled.readAll()
    );
    const { oneOff: scheduled, series } = countScheduled(records ?? []);
    const window = contextWindow(contextUsage);
    const figures: LaneFigures = {
      model: settings.model,
      ...(contextUsage?.model
        ? {
            runningModel: {
              set: settings.model,
              id: contextUsage.model,
              version: this.config.string(IMAGE_VERSION_ENV),
            },
          }
        : {}),
      effort: settings.effort ?? null,
      ctx: contextUsage ? contextUsage.percentage : null,
      // The auto-compact window set (null: auto) and the one in force in the live session
      autoCompactWindow: settings.autoCompactWindow ?? null,
      ctxWindow: window?.window ?? null,
      ctxWindowSource: window?.source ?? null,
      ctxThreshold: window?.threshold ?? null,
      lastAnswerAt: state.lastAnswerAt,
      ...(state.lastHandoverAt ? { handoverAt: state.lastHandoverAt } : {}),
      // The candidate function of candidate mode (modules/stack/candidate.tf): the pinned status shows 🧪
      ...(this.config.string('CANDIDATE_LANE', '') ? { candidate: true } : {}),
    };
    const shared: SharedFigures = {
      windows: Object.keys(state.planWindows).length ? state.planWindows : undefined,
      speech:
        usage && typeof usage.usd === 'number' && usage.budget
          ? `$${usage.usd.toFixed(2)}/${Number(usage.budget)}`
          : undefined,
      voice: {
        mode: this.voice.voiceMode(),
        model: this.voice.voiceModel(),
        name: this.voice.voiceName(),
      },
      timeZone: settings.timeZone,
      scheduled,
      series,
      // The versions of the status's bottom line: this function's environment follows every apply at once (a running
      // worker's does not), and its image is the same build as the worker image published last (what the worker's next
      // start runs; the apply after a publish moves this function to it)
      platform: this.config.string(PLATFORM_VERSION_ENV),
      nextWorkerVersion: this.config.string(IMAGE_VERSION_ENV),
    };
    let record: StatusRecord;
    try {
      record = await this.store.updateJson<StatusRecord & Record<string, unknown>>(
        STATUS_KEY,
        (current) =>
          mergeStatus(current, { lane: 'fastLane', figures, shared }) as StatusRecord &
            Record<string, unknown>
      );
    } catch (error) {
      this.logger.warn('status record failed', { error });
      record = mergeStatus(null, { lane: 'fastLane', figures, shared });
    }
    if (record?.statusMessageId) state.statusMessageId = record.statusMessageId;
    else if (!state.statusMessageId) {
      // Before both lanes kept it in the record, the worker's meta.json held the id
      const meta = await this.read<MetaFile>(STATE_KEYS.META, 'meta read');
      state.statusMessageId = meta?.statusMessageId ?? null;
    }
    // The worker's state from its progress record, its settings from state/settings.json while it sleeps
    const [progress, own, meta] = await Promise.all([
      this.read<ProgressRecord>(STATE_KEYS.PROGRESS, 'progress read'),
      this.read<SettingsFile>(SETTINGS_KEY, 'settings read'),
      this.read<MetaFile>(STATE_KEYS.META, 'meta read'),
    ]);
    const resolved = resolveSettings(own, meta);
    record = {
      ...record,
      worker: workerView(record?.worker, {
        progress,
        stored: resolved.worker as unknown as Record<string, unknown>,
        handoverAt: record?.fastLane?.handoverAt ?? null,
      }),
    };
    return renderStatus(this.i18n, record, {
      timeZone: settings.timeZone,
      modes: MODES,
      voiceModels: VOICE_MODELS,
      // The windows set, from settings.json (the source of truth: the worker's own figures lag a change made here)
      autoCompactSet: {
        worker: resolved.worker.autoCompactWindow,
        fastLane: resolved.fastLane.autoCompactWindow,
      },
    });
  }
}
