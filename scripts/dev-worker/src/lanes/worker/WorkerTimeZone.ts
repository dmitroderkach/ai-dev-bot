import { inject, injectable } from '../../di/decorators';
import { GeocodingClient } from '../../clients/GeocodingClient';
import { BestEffort } from '../../core/BestEffort';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { Logger } from '../../core/Logger';
import { Chat } from '../../services/Chat';
import { Interactions } from '../../services/Interactions';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { ScheduledTaskStore } from '../../services/ScheduledTaskStore';
import { timeZoneKeyboard, type TimeZoneChoice } from '../../utils/Keyboards';
import { isTimeZone, timeZoneChoices, type GeocodedPlace } from '../../utils/SessionState';
import { callbackData, escapeHtml } from '../../utils/TelegramFormat';
import type { InlineKeyboard } from '../../types/telegram';
import { WorkerSettings } from './WorkerSettings';
import { WorkerState } from './WorkerState';

/**
 * `/timezone` [city | IANA name] answered by the worker: the owner's working time zone (times in the chat, the wall
 * clock of recurring series). A city is geocoded; the biggest place by far is taken with the others a button away,
 * several similar ones are offered as buttons. Claude is told about the change with the next message.
 */
@injectable()
export class WorkerTimeZone {
  private readonly logger: Logger;
  /** City choices waiting for a button: id → choices. */
  private readonly offers = new Map<string, TimeZoneChoice[]>();

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(GeocodingClient) private readonly geocoding: GeocodingClient,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('WorkerTimeZone');
  }

  private localTime(timeZone: string): string {
    return new Date().toLocaleString('uk-UA', { timeZone, hour: '2-digit', minute: '2-digit' });
  }

  private async setTimeZone(
    timeZone: string,
    place: string | null,
    keyboard?: InlineKeyboard
  ): Promise<void> {
    this.state.patchMeta({ timeZone });
    await this.settings.saveMetaQuietly();
    this.state.notesForClaude.push(
      `[Worker note: the owner's working time zone is now ${timeZone}${place ? ` (${place})` : ''}; read times the owner gives in it.]`
    );
    // Recurring series run at the owner's wall clock in the current zone: their next run moves at once
    const moved =
      (await this.bestEffort.run(
        { reason: 'recurring series to the new zone', service: 'S3', operation: 'updateObject' },
        () => this.scheduled.retimeAll(timeZone)
      )) ?? 0;
    const text =
      `🕐 Таймзона: ${timeZone}${place ? ` (${place})` : ''}, зараз ${this.localTime(timeZone)}.\n` +
      (moved ? `🔁 Регулярні задачі (${moved}) тепер за цим часом.\n` : '') +
      'Щоденний онкол лишається за розкладом у terraform (18:00 Europe/Warsaw).';
    if (keyboard) await this.chat.call('sendMessage', { text, reply_markup: keyboard });
    else await this.chat.say(text);
  }

  /** `/timezone` [argument]. */
  public async command(argument?: string): Promise<void> {
    const query = (argument ?? '').trim();
    const current = this.zone.get();
    if (!query) {
      await this.chat.say(
        `🕐 Робоча таймзона: ${current}, зараз ${this.localTime(current)}.\n/timezone <місто> або /timezone Europe/Kyiv — змінити`
      );
      return;
    }
    if (isTimeZone(query)) return this.setTimeZone(query, null);
    let results: GeocodedPlace[] = [];
    try {
      results = await this.geocoding.searchPlaces(query);
    } catch (error) {
      this.logger.warn('geocoding failed', { error });
      await this.chat.say(
        '⚠️ Не вдалося знайти місто (геокодер недоступний). Можна вказати таймзону напряму: /timezone Europe/Kyiv'
      );
      return;
    }
    const { choices, auto, guessed } = timeZoneChoices(results, query);
    if (!choices.length) {
      await this.chat.say(
        `🔎 Не знайшов «${query}». Напиши інакше (наприклад англійською) або /timezone Europe/Kyiv`
      );
      return;
    }
    if (auto && guessed) {
      // The biggest place by far is taken; the others are one button away
      const id = this.interactions.newPendingId();
      this.offers.set(id, choices);
      return this.setTimeZone(auto, choices[0].label, {
        inline_keyboard: [
          [{ text: '🔁 Не те місто?', callback_data: callbackData('tz', id, 'more') }],
        ],
      });
    }
    if (auto) return this.setTimeZone(auto, choices.length === 1 ? choices[0].label : query);
    const id = this.interactions.newPendingId();
    this.offers.set(id, choices);
    await this.chat.sayHtml(
      `🔎 Знайшов кілька «${escapeHtml(query)}». Яке місто?`,
      timeZoneKeyboard(id, choices)
    );
  }

  /** A city button of `/timezone`. */
  public async onButton(messageId: number, id: string, value: string): Promise<void> {
    await this.chat.editButtons(messageId);
    const offered = this.offers.get(id);
    if (value === 'more' && offered) {
      await this.chat.sayHtml('🔎 Яке місто?', timeZoneKeyboard(id, offered));
      return;
    }
    const choice = offered?.[Number(value)];
    if (!choice) {
      await this.chat.say('ℹ️ Це питання вже неактуальне');
      return;
    }
    this.offers.delete(id);
    await this.setTimeZone(choice.timeZone, choice.label);
  }
}
