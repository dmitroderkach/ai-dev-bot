import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { DEFAULT_MODE, MODES, type LaneCode } from '../../../constants/chat';
import { languageChangedNote, type Language } from '../../../constants/i18n';
import { validLanguage } from '../../../i18n/languages';
import { Translator } from '../../../i18n/Translator';
import { SDK_MODES, WORKER_KEYS } from '../../../constants/worker';
import { STATUS_KEY } from '../../../utils/state/StatusView';
import { Chat } from '../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { VoiceSettings, type VoicePreferences } from '../../../services/voice/VoiceSettings';
import { isTimeZone } from '../../../utils/settings/TimeZones';
import {
  AUTO_COMPACT_DEFAULTS,
  DEFAULT_TIME_ZONE,
  SETTINGS_KEY,
  changedAutoCompact,
  changedSettings,
  contextWindow,
  explicitAutoCompact,
  resolveSettings,
} from '../../../utils/Settings';
import type { ContextUsage, ContextWindow, SettingsFile } from '../../../types/settings';
import { WorkerState } from '../session/WorkerState';
import { ownerReason } from '../../../utils/OwnerErrorText';

type Sections = Record<string, Record<string, unknown>>;

const VOICE_KEYS = ['voiceMode', 'voiceName', 'voiceModel'] as const;

/**
 * The worker's settings (mode, model, effort, auto-compact window) and the shared ones it mirrors (time zone, chat
 * language, voice):
 * meta.json is this run's copy, state/settings.json the source both lanes share. Only the keys this worker changed
 * are written back (a conditional write), so a change the fast lane made meanwhile is never undone. A change of the
 * session's own settings is applied to the live session too.
 */
@injectable()
export class WorkerSettings {
  private readonly logger: Logger;
  private readonly defaultModel: string;
  /** The sections as this worker last wrote or read them: only keys that differ from these are written. */
  private lastMirrored: Sections | null = null;
  private settingsWrites: Promise<void> = Promise.resolve();
  /** The mode before plan mode: where Claude Code's own return from plan (SDK `default`) lands. */
  private modeBeforePlan: string | null = null;
  /** The chat language was read once: a later change is a switch Claude is told about. */
  private languageSynced = false;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(VoiceSettings) private readonly voiceSettings: VoiceSettings,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('WorkerSettings');
    this.defaultModel = config.string('CLAUDE_MODEL', 'opus');
  }

  /** The worker mode (MODES): bypass (default), auto, manual, plan. */
  public currentMode(): string {
    const mode = this.state.meta?.mode;
    return mode && MODES[mode] ? mode : DEFAULT_MODE;
  }

  public modelName(): string {
    return this.state.meta?.model ?? this.defaultModel;
  }

  public get workerModel(): string {
    return this.defaultModel;
  }

  /** The owner's working time zone from meta.json (default Europe/Warsaw). */
  public ownerTimeZone(): string {
    const zone = this.state.meta?.timeZone;
    return isTimeZone(zone) ? (zone as string) : DEFAULT_TIME_ZONE;
  }

  /** The worker's auto-compact window: the owner's choice (settings.json), else 1M (the owner's decision). */
  public workerAutoCompact(): number | null {
    const explicit = explicitAutoCompact(this.state.meta);
    return 'autoCompactWindow' in explicit
      ? (explicit.autoCompactWindow ?? null)
      : AUTO_COMPACT_DEFAULTS.worker;
  }

  /**
   * The voice settings, the time zone and the chat language of meta.json, to the services that read them. A language
   * changed while the session runs (its system prompt names the old one) is a note for Claude (the newest only):
   * MessageDelivery sends it at once or with the next owner message.
   */
  public syncShared(): void {
    this.zone.set(this.ownerTimeZone());
    const previous = this.i18n.current;
    this.i18n.setLanguage(this.state.meta?.language);
    if (this.languageSynced && this.i18n.current !== previous)
      this.state.languageNote = languageChangedNote(this.i18n.current);
    this.languageSynced = true;
    const voice: VoicePreferences = {};
    for (const key of VOICE_KEYS) {
      const value = this.state.meta?.[key];
      if (value !== undefined) voice[key] = value;
    }
    this.voiceSettings.load(voice);
  }

  /** Upload meta.json only (settings change between full saves); the pinned status and settings.json follow. */
  public async saveMeta(): Promise<void> {
    this.syncShared();
    await this.store.put(WORKER_KEYS.META, JSON.stringify(this.state.meta ?? {}));
    this.pinned.scheduleUpdate();
    void this.mirrorSettings();
  }

  /** saveMeta whose failure is only logged (a setting the session already took). */
  public async saveMetaQuietly(): Promise<void> {
    await this.bestEffort.run({ reason: 'meta.json', service: 'S3', operation: 'putObject' }, () =>
      this.saveMeta()
    );
  }

  /** The worker's settings and the shared ones as they are in settings.json. */
  private sections(): Sections {
    const shared: Record<string, unknown> = { timeZone: this.ownerTimeZone() };
    // Only a language the owner chose: the default is never written
    const language = validLanguage(this.state.meta?.language);
    if (language) shared.language = language;
    for (const key of VOICE_KEYS)
      if (this.state.meta?.[key] !== undefined) shared[key] = this.state.meta[key];
    return {
      worker: {
        model: this.modelName(),
        effort: this.state.meta?.effort ?? null,
        mode: this.currentMode(),
        // Only an explicit choice (/autocompact): the default is never written to settings.json
        ...explicitAutoCompact(this.state.meta),
      },
      shared,
    };
  }

  /** Write the worker's own changes to state/settings.json (only the keys it changed since it last read or wrote). */
  public mirrorSettings(): Promise<void> {
    const patch = changedSettings(this.sections(), this.lastMirrored);
    if (!Object.keys(patch).length) return this.settingsWrites;
    this.lastMirrored = {
      worker: { ...(this.lastMirrored?.worker ?? {}), ...(patch.worker ?? {}) },
      shared: { ...(this.lastMirrored?.shared ?? {}), ...(patch.shared ?? {}) },
    };
    this.settingsWrites = this.settingsWrites.then(async () => {
      await this.bestEffort.run(
        { reason: 'settings.json', service: 'S3', operation: 'updateJson' },
        () =>
          this.store.updateJson<SettingsFile & Record<string, unknown>>(
            SETTINGS_KEY,
            (current) => ({
              ...current,
              worker: { ...(current?.worker ?? {}), ...(patch.worker ?? {}) },
              shared: { ...(current?.shared ?? {}), ...(patch.shared ?? {}) },
            })
          )
      );
    });
    return this.settingsWrites;
  }

  /** At start, before the first line in the chat: the chat language of state/settings.json (English when none). */
  public async loadLanguage(): Promise<void> {
    const file = await this.bestEffort.run(
      { reason: 'settings.json language at start', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<SettingsFile>(SETTINGS_KEY)
    );
    this.i18n.setLanguage(file?.shared?.language);
  }

  /**
   * The settings at start: state/settings.json (either lane may have changed them while the worker slept) over
   * meta.json's old values; written back once, so settings.json has them from then on.
   */
  public async loadSettingsFile(): Promise<void> {
    const file = await this.bestEffort.run(
      { reason: 'settings.json at start', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<SettingsFile>(SETTINGS_KEY)
    );
    const { worker, shared } = resolveSettings(file, this.state.meta, {
      workerModel: this.defaultModel,
    });
    const meta = this.state.patchMeta({
      model: worker.model,
      mode: worker.mode,
      timeZone: shared.timeZone,
    });
    // The auto-compact window only when the owner set one (settings.json); not set: the code's default, not written
    delete meta.autoCompactWindow;
    Object.assign(meta, explicitAutoCompact(file?.worker));
    if (worker.effort) meta.effort = worker.effort;
    else delete meta.effort;
    for (const key of VOICE_KEYS) if (shared[key] !== undefined) meta[key] = shared[key];
    const language = validLanguage(file?.shared?.language);
    if (language) meta.language = language;
    // What the file says now is the base: later only this worker's own changes are written over it
    this.lastMirrored = {
      worker: { ...(file?.worker ?? {}) },
      shared: { ...(file?.shared ?? {}) },
    };
    this.syncShared();
    await this.mirrorSettings();
  }

  /**
   * Switch the mode for the session now (and for later runs). False when the SDK refused it. `apply: false` only
   * records a mode the session is already in; `announce: 'self'` says in the chat that Claude switched itself.
   */
  public async setMode(
    mode: string,
    {
      quiet = false,
      apply = true,
      announce = null,
    }: { quiet?: boolean; apply?: boolean; announce?: 'self' | null } = {}
  ): Promise<boolean> {
    const previous = this.currentMode();
    if (mode === 'plan' && previous !== 'plan') this.modeBeforePlan = previous;
    this.state.patchMeta({ mode });
    if (this.state.session && apply) {
      try {
        await this.state.session.setPermissionMode(SDK_MODES[mode] as 'default');
      } catch (error) {
        this.state.patchMeta({ mode: previous });
        this.logger.warn(`mode ${mode} refused by the session`, { error });
        await this.chat.say(
          this.i18n.t('settings.modeRefused', { mode, reason: ownerReason(this.i18n, error) })
        );
        return false;
      }
    }
    await this.saveMetaQuietly();
    if (announce === 'self') {
      await this.chat.say(
        this.i18n.t('settings.modeSwitchedByClaude', {
          emoji: MODES[mode].emoji,
          mode,
          previous,
        })
      );
    } else if (!quiet) {
      await this.chat.say(this.i18n.t('settings.modeSet', { emoji: MODES[mode].emoji, mode }));
    }
    return true;
  }

  /**
   * The session's own permission mode (SDK `status` messages): keep /mode true when Claude Code changes it by itself
   * and say so in the chat. `default` is bypass or manual: the one before plan mode.
   */
  public async syncSdkMode(sdkMode: string): Promise<void> {
    // A plan-mode tool call is in flight: the worker sets the owner's choice after its result
    if (this.state.modeAfterTool.size) return;
    if (SDK_MODES[this.currentMode()] === sdkMode) return;
    let mode: string | null = null;
    if (sdkMode === 'plan' || sdkMode === 'auto') mode = sdkMode;
    else if (sdkMode === 'default')
      mode = ['bypass', 'manual'].includes(this.modeBeforePlan ?? '')
        ? (this.modeBeforePlan as string)
        : DEFAULT_MODE;
    if (!mode) {
      this.logger.info(`session permission mode ${sdkMode} has no /mode counterpart`);
      await this.chat.say(this.i18n.t('settings.modeUnknown', { mode: sdkMode }));
      return;
    }
    // The session is in that mode already (`default` is bypass and manual alike): record it, do not apply it
    await this.setMode(mode, { quiet: true, apply: false, announce: 'self' });
  }

  /** Switch the session's model now and for later runs. */
  public async setModel(model: string): Promise<boolean> {
    try {
      await this.state.session?.setModel(model);
    } catch (error) {
      this.logger.warn(`model ${model} refused by the session`, { error });
      await this.chat.say(
        this.i18n.t('settings.modelRefused', { model, reason: ownerReason(this.i18n, error) })
      );
      return false;
    }
    this.state.patchMeta({ model });
    await this.saveMetaQuietly();
    return true;
  }

  /** Set the effort now and for later runs; 'default' goes back to the model's own. */
  public async setEffort(level: string): Promise<boolean> {
    const effort = level === 'default' ? null : level;
    try {
      await this.state.session?.applyFlagSettings({ effortLevel: effort } as never);
    } catch (error) {
      this.logger.warn(`effort ${level} refused by the session`, { error });
      await this.chat.say(
        this.i18n.t('settings.effortRefused', { level, reason: ownerReason(this.i18n, error) })
      );
      return false;
    }
    const meta = this.state.patchMeta({ effort });
    if (!effort) delete meta.effort;
    await this.saveMetaQuietly();
    return true;
  }

  /**
   * A new auto-compact window: kept in meta.json for the next session start and sent to the live session too (Claude
   * Code takes it only at session start, so the send is best effort).
   */
  public async setAutoCompact(value: number | null, { save = true } = {}): Promise<boolean> {
    this.state.patchMeta({ autoCompactWindow: value });
    await this.bestEffort.run(
      {
        reason: 'auto-compact window to the live session',
        service: 'Claude',
        operation: 'applyFlagSettings',
      },
      async () =>
        this.state.session?.applyFlagSettings({ autoCompactWindow: value ?? null } as never)
    );
    if (save) await this.saveMetaQuietly();
    return true;
  }

  /**
   * `/language` in the worker: kept in meta.json and settings.json (a failed save throws: the command tells the
   * owner), the chat and Claude switch at once.
   */
  public async setLanguage(language: Language): Promise<void> {
    this.state.patchMeta({ language });
    await this.saveMeta();
  }

  /**
   * Before a turn, from settings.json: the chat language (a change whose control message did not arrive) and the
   * worker's auto-compact window (the fast lane's /autocompact writes it; no control message).
   */
  public async syncBeforeTurn(): Promise<void> {
    const file = await this.bestEffort.run(
      { reason: 'settings.json before a turn', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<SettingsFile>(SETTINGS_KEY)
    );
    const language = validLanguage(file?.shared?.language);
    if (language && language !== validLanguage(this.state.meta?.language)) {
      // Already in the file: not a change of this worker's to write back
      this.lastMirrored = {
        ...(this.lastMirrored ?? {}),
        shared: { ...(this.lastMirrored?.shared ?? {}), language },
      };
      this.state.patchMeta({ language });
      this.syncShared();
    }
    const value = changedAutoCompact(file ?? null, this.workerAutoCompact());
    if (value === undefined) return;
    // Already in the file: not a change of this worker's to write back
    this.lastMirrored = {
      ...(this.lastMirrored ?? {}),
      worker: { ...(this.lastMirrored?.worker ?? {}), autoCompactWindow: value },
    };
    this.logger.info(
      `auto-compact window from settings.json: ${value ?? 'auto'} (applies from the next start)`
    );
    await this.setAutoCompact(value);
  }

  /** The live session's context usage, or null. */
  public async contextUsage(): Promise<ContextUsage | null> {
    const usage = await this.bestEffort.run(
      { reason: 'context usage', service: 'Claude', operation: 'getContextUsage' },
      async () => this.state.session?.getContextUsage({ detail: 'summary' } as never)
    );
    return (usage as ContextUsage | undefined) ?? null;
  }

  /** The auto-compact window in force in the live session, or the fast lane's last figures (status.json). */
  public async windowInForce(lane: LaneCode): Promise<ContextWindow | null> {
    if (lane === 'w') return contextWindow(await this.contextUsage());
    const status = await this.bestEffort.run(
      { reason: 'status.json', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<{ fastLane?: Record<string, unknown> }>(STATUS_KEY)
    );
    const figures = status?.fastLane;
    return typeof figures?.ctxWindow === 'number'
      ? {
          window: figures.ctxWindow,
          source: (figures.ctxWindowSource as string | null) ?? null,
          threshold: (figures.ctxThreshold as number | null) ?? null,
        }
      : null;
  }
}
