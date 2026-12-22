import { inject, injectable } from '../../di/decorators';
import { GoogleAuth } from '../../clients/google/GoogleAuth';
import { PubSubClient } from '../../clients/google/PubSubClient';
import { StateStore } from '../../clients/aws/StateStore';
import { VOICE_MODELS } from '../../constants/chat';
import { GOOGLE } from '../../constants/google';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import { GoogleApiError } from '../../errors/GoogleApiError';
import { Translator } from '../../i18n/Translator';
import type { SpeechUsage } from '../../types/progress';
import {
  budgetFigureStale,
  budgetLevel,
  budgetStates,
  latestBudgetState,
  mergeSpeechUsage,
  pullErrorAfter,
  quietAfterPull,
  SPEECH_BUDGET_NAME,
  type ReceivedMessage,
} from '../../utils/voice/SpeechBudget';
import { voiceModelKey } from '../../utils/voice/VoiceModels';
import { ownerReason } from '../../utils/OwnerErrorText';
import { Chat } from '../chat/Chat';
import { OwnerTimeZone } from '../chat/OwnerTimeZone';
import { VoiceSettings } from './VoiceSettings';

const SPEECH_USAGE_KEY = 'state/voice-usage.json';
/** Pull Google's budget figure this often (and before a Gemini reply when the last pull is older). */
export const BUDGET_PULL_MS = 15 * 60 * 1000;
/** At most this many pulls in a row to empty the subscription's backlog (100 messages each). */
const BUDGET_PULL_ROUNDS = 10;
const BUDGET_PULL_MESSAGES = 100;
const BUDGET_PULL_TIMEOUT_MS = 10_000;
/** The record notes a pull that found nothing new this often (an S3 write), not on every pull. */
const QUIET_SAVE_MS = 60 * 60 * 1000;
const HOUR_MS = 3_600_000;

/** The Gemini speech budget is spent (or Gemini speech is off): Chirp 3 HD speaks instead. */
export class SpeechBudgetError extends AppRuntimeError {}

const usd = (value: unknown): string => `$${Number(value).toFixed(2)}`;

/**
 * The Gemini speech budget (both lanes) from Google's own figures: the Cloud Billing budget's Pub/Sub notifications,
 * pulled regularly and before a Gemini reply, kept in the state bucket (merged with the other lane's), with the 80%
 * warning, the stale-data note and the "spent" line said once each.
 *
 * Env: TTS_MONTHLY_BUDGET_USD (0 = no Gemini speech); TTS_BUDGET_SUBSCRIPTION (the pull subscription's id in the
 * service account's project; unset, empty or invalid: GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT); GOOGLE_TTS_API_KEY
 * (GoogleAuth).
 */
@injectable()
export class GeminiSpeechBudget {
  private readonly logger: Logger;
  private readonly geminiSpeechOff: boolean;
  /** The budget's Pub/Sub subscription id (in the service account's project). */
  private readonly subscriptionId: string;
  private lastBudgetPull = 0;
  /** The Gemini figure changed (the lane refreshes its pinned status). */
  public onUsageChanged: () => void = () => undefined;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(VoiceSettings) private readonly settings: VoiceSettings,
    @inject(StateStore) private readonly store: StateStore,
    @inject(GoogleAuth) private readonly google: GoogleAuth,
    @inject(PubSubClient) private readonly pubsub: PubSubClient,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('GeminiSpeechBudget');
    this.geminiSpeechOff = Number.parseFloat(config.string('TTS_MONTHLY_BUDGET_USD', '')) === 0;
    this.subscriptionId = this.budgetSubscription(config);
  }

  /** TTS_BUDGET_SUBSCRIPTION when it is a valid Pub/Sub subscription id; otherwise the default (an invalid one warned). */
  private budgetSubscription(config: Config): string {
    const id = config.string('TTS_BUDGET_SUBSCRIPTION', GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT);
    if (GOOGLE.BUDGET_SUBSCRIPTION_PATTERN.test(id)) return id;
    this.logger.warn(
      'TTS_BUDGET_SUBSCRIPTION is not a Pub/Sub subscription id: the default is used',
      {
        value: id,
        default: GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT,
      }
    );
    return GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT;
  }

  /**
   * The saved budget state or null. Only a missing object means "none yet": any other failure throws, so a failed
   * read never replaces Google's figure.
   */
  public async speechUsage(): Promise<SpeechUsage | null> {
    const usage = await this.store.getJson<SpeechUsage & { month?: string }>(SPEECH_USAGE_KEY);
    if (usage === null) return null;
    // The earlier estimate (`month`, `seconds`) is not Google's figure: ignored, replaced by the first pull
    if (usage.period) return usage;
    const { waitingSince = null, staleNoted, quiet, pullError } = usage;
    return {
      waitingSince,
      ...(staleNoted ? { staleNoted } : {}),
      ...(quiet ? { quiet } : {}),
      ...(pullError ? { pullError } : {}),
    };
  }

  /** Save the budget state, merged with what the other lane may have saved meanwhile (conditional write). */
  private async saveSpeechUsage(usage: SpeechUsage, figureChanged = true): Promise<void> {
    if (figureChanged) this.onUsageChanged();
    await this.bestEffort.run(
      { reason: 'speech budget record', service: 'S3', operation: 'updateObject' },
      () =>
        this.store.updateJson<Record<string, unknown>>(
          SPEECH_USAGE_KEY,
          (current) =>
            (mergeSpeechUsage(current as SpeechUsage, usage) ?? {}) as Record<string, unknown>
        )
    );
  }

  /**
   * Pull Google's budget notifications, keep the newest figure and acknowledge everything pulled (test messages too);
   * the 80% warning, the stale-data note and the note about failing pulls are sent from here.
   */
  public async pullSpeechBudget(): Promise<void> {
    const account = this.google.serviceAccount();
    if (!account || this.geminiSpeechOff) return;
    this.lastBudgetPull = Date.now();
    const subscription = `projects/${account.project_id}/subscriptions/${this.subscriptionId}`;
    let received: ReceivedMessage[];
    try {
      received = await this.pullBacklog(subscription);
    } catch (error) {
      this.logger.warn('budget pull failed', { error });
      await this.notePullError(error);
      return;
    }
    try {
      const states = budgetStates(received);
      const saved = await this.speechUsage();
      let usage: SpeechUsage = latestBudgetState(saved?.period ? saved : null, states) ?? {
        ...saved,
        waitingSince: saved?.waitingSince ?? new Date().toISOString(),
      };
      const level = budgetLevel(usage);
      const warn = level === 'warn' && usage.warned !== usage.period;
      if (warn) usage = { ...usage, warned: usage.period };
      const quiet = quietAfterPull(usage, this.lastBudgetPull);
      // This pull worked: a noted failure is over
      usage = { ...usage, quiet, pullError: undefined };
      const stale = this.geminiChosen() && budgetFigureStale(usage, this.lastBudgetPull);
      if (stale) usage = { ...usage, staleNoted: quiet?.figure };
      if (states.length || warn || stale || !saved || saved.pullError)
        await this.saveSpeechUsage(usage);
      else if (this.quietToSave(saved, usage)) await this.saveSpeechUsage(usage, false);
      // Acknowledged only once saved, so a failed save gets the figures again next time
      if (received.length) {
        await this.bestEffort.run(
          { reason: 'budget acknowledge', service: 'Google', operation: 'acknowledge' },
          () =>
            this.pubsub.acknowledge(
              subscription,
              received.map((item) => String(item.ackId))
            )
        );
      }
      if (warn) {
        await this.bestEffort.run(
          { reason: 'speech budget warning', service: 'Telegram', operation: 'sendMessage' },
          () =>
            this.chat.say(
              this.i18n.t('voice.budgetWarning', {
                spent: usd(usage.usd),
                budget: usd(usage.budget),
              }),
              { silent: true }
            )
        );
      }
      if (stale) await this.sayBudgetStale(usage);
    } catch (error) {
      this.logger.warn('budget figure not kept', { error });
    }
  }

  /** Everything waiting in the subscription: one pull returns only part of the backlog, so until it is empty. */
  private async pullBacklog(subscription: string): Promise<ReceivedMessage[]> {
    const received: ReceivedMessage[] = [];
    for (let round = 0; round < BUDGET_PULL_ROUNDS; round++) {
      const batch = await this.pubsub.pull(
        subscription,
        BUDGET_PULL_MESSAGES,
        BUDGET_PULL_TIMEOUT_MS
      );
      if (!batch.length) break;
      received.push(...batch);
    }
    return received;
  }

  /**
   * A pull failed: kept in the record, and said in the chat once per failure when it lasts (pullErrorAfter). Decided in
   * the conditional write itself, so of both lanes only one says it.
   */
  private async notePullError(error: unknown): Promise<void> {
    if (!this.geminiChosen()) return;
    const status = error instanceof GoogleApiError ? error.status : undefined;
    let toSay: SpeechUsage | null = null;
    const kept = await this.bestEffort.run(
      { reason: 'speech budget record', service: 'S3', operation: 'updateObject' },
      () =>
        this.store.updateJson<Record<string, unknown>>(SPEECH_USAGE_KEY, (current) => {
          const usage = (current ?? {}) as SpeechUsage;
          const pullError = pullErrorAfter(usage.pullError, status, this.lastBudgetPull);
          toSay = pullError.noted && !usage.pullError?.noted ? usage : null;
          return { ...usage, pullError };
        })
    );
    if (kept && toSay) await this.sayPullFailed(toSay, error);
  }

  private async sayPullFailed(usage: SpeechUsage, error: unknown): Promise<void> {
    await this.bestEffort.run(
      { reason: 'speech budget note', service: 'Telegram', operation: 'sendMessage' },
      () =>
        this.chat.say(
          this.i18n.t('voice.budgetPullFailed', {
            budgetName: SPEECH_BUDGET_NAME,
            reason: ownerReason(this.i18n, error),
            last: this.lastFigure(usage),
            subscription: this.subscriptionId,
          }),
          { silent: true }
        )
    );
  }

  /** " (last: $5.43, 12:00)" of the figure, or nothing when there has been none. */
  private lastFigure(usage: SpeechUsage): string {
    if (!usage.updatedAt) return '';
    return this.i18n.t('voice.budgetStaleLast', {
      spent: usd(usage.usd),
      time: this.zone.time(new Date(usage.updatedAt)),
    });
  }

  /**
   * A Gemini speech model is chosen (VoiceService.voiceModel: a retired key maps to its 3.8 model, an unknown one counts
   * as Chirp 3 HD, which has none).
   */
  private geminiChosen(): boolean {
    const model = voiceModelKey(this.settings.get()?.voiceModel);
    return Boolean(model && VOICE_MODELS[model].model);
  }

  /** The saved record does not know yet since when the pulls find nothing, or its last such pull is QUIET_SAVE_MS old. */
  private quietToSave(saved: SpeechUsage, usage: SpeechUsage): boolean {
    if (saved.quiet?.since !== usage.quiet?.since) return true;
    return this.lastBudgetPull - Date.parse(String(saved.quiet?.lastPullAt)) >= QUIET_SAVE_MS;
  }

  private async sayBudgetStale(usage: SpeechUsage): Promise<void> {
    await this.bestEffort.run(
      { reason: 'speech budget note', service: 'Telegram', operation: 'sendMessage' },
      () =>
        this.chat.say(
          this.i18n.t('voice.budgetStale', {
            budgetName: SPEECH_BUDGET_NAME,
            last: this.lastFigure(usage),
            subscription: this.subscriptionId,
          }),
          { silent: true }
        )
    );
  }

  /** The `/voice` menu's line about the budget: Google's figure and its age, or why there is none. */
  public async speechUsageText(): Promise<string> {
    if (this.geminiSpeechOff) return this.i18n.t('voice.geminiOff');
    const usage = await this.bestEffort.run(
      { reason: 'speech budget read', service: 'S3', operation: 'getObject' },
      () => this.speechUsage()
    );
    if (budgetLevel(usage) === 'none')
      return this.i18n.t('voice.usageNone', { budgetName: SPEECH_BUDGET_NAME });
    const age = Math.max(
      0,
      Math.round((Date.now() - Date.parse(String(usage?.updatedAt))) / HOUR_MS)
    );
    return this.i18n.t('voice.usage', {
      spent: usd(usage?.usd),
      budget: usd(usage?.budget),
      hours: age,
    });
  }

  /** A pull when the last one is older than BUDGET_PULL_MS (none yet in this process: at once). */
  public async pullSpeechBudgetIfDue(): Promise<void> {
    if (Date.now() - this.lastBudgetPull > BUDGET_PULL_MS) await this.pullSpeechBudget();
  }

  /** Throws SpeechBudgetError when Google's figure says the budget is spent (saying so once a period). */
  public async checkSpeechBudget(): Promise<void> {
    if (this.geminiSpeechOff) throw new SpeechBudgetError(this.i18n.t('voice.geminiOff'));
    await this.pullSpeechBudgetIfDue();
    // Unreadable usage does not block speech (the next request checks again)
    const usage = await this.bestEffort.run(
      { reason: 'speech budget read', service: 'S3', operation: 'getObject' },
      () => this.speechUsage()
    );
    if (!usage || budgetLevel(usage) !== 'exhausted') return;
    if (usage.exhausted !== usage.period) {
      await this.saveSpeechUsage({ ...usage, exhausted: usage.period });
      await this.chat.say(
        this.i18n.t('voice.budgetExhausted', { spent: usd(usage.usd), budget: usd(usage.budget) })
      );
    }
    throw new SpeechBudgetError(this.i18n.t('voice.budgetExhaustedReason'));
  }
}
