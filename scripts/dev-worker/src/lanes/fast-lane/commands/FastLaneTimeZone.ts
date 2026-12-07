import { languagesFrom } from '../../../constants/i18n';
import { inject, injectable } from '../../../di/decorators';
import { GeocodingClient } from '../../../clients/GeocodingClient';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import { escapeHtml } from '../../../utils/telegram/TelegramFormat';
import { timeZoneZoneKeyboard } from '../../../utils/settings/TimeZoneKeyboards';
import { isTimeZone, timeZoneChoices } from '../../../utils/settings/TimeZones';
import { FastLaneSession } from '../session/FastLaneSession';
import { FastLaneWorkerLink } from './FastLaneWorkerLink';

/**
 * `/timezone` [city | IANA name] in the fast lane: the owner's working time zone, a shared setting (settings.json, a
 * running worker gets it as a control message). A city is geocoded; the biggest place by far is taken with the others
 * a button away (`tz:z:<zone>`), several similar ones are offered as buttons.
 */
@injectable()
export class FastLaneTimeZone {
  private readonly logger: Logger;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(FastLaneWorkerLink) private readonly link: FastLaneWorkerLink,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(GeocodingClient) private readonly geocoding: GeocodingClient,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneTimeZone');
  }

  private localTime(timeZone: string): string {
    return new Date().toLocaleString(this.i18n.locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private async setTimeZone(timeZone: string, place: string | null): Promise<void> {
    await this.link.setShared({ timeZone });
    // This lane's own view at once (it read the zone at the invocation's start), as the worker's
    this.zone.set(timeZone);
    this.session.applyTimeZone(timeZone);
    // Series run at the owner's wall clock in the current zone: their next run moves with it at once
    const moved = await this.scheduled.retimeAll(timeZone);
    const time = this.localTime(timeZone);
    await this.chat.say(
      [
        place
          ? this.i18n.t('commands.timeZoneSetPlace', { zone: timeZone, place, time })
          : this.i18n.t('commands.timeZoneSet', { zone: timeZone, time }),
        ...(moved ? [this.i18n.t('commands.seriesMoved', { count: moved })] : []),
        this.i18n.t('commands.oncallSchedule'),
      ].join('\n')
    );
    // The pinned status shows the new zone (after the line; a button press's hold lets it run when the press is done)
    void this.pinned.update();
  }

  /** `/timezone` [argument]: the zone now, or the zone (or city) given. */
  public async command(argument: string): Promise<void> {
    if (!argument) {
      const { timeZone } = (await this.link.settings()).shared;
      await this.chat.say(
        this.i18n.t('commands.timeZoneNow', { zone: timeZone, time: this.localTime(timeZone) })
      );
      return;
    }
    if (isTimeZone(argument)) return this.setTimeZone(argument, null);
    let results;
    try {
      results = await this.geocoding.searchPlaces(argument, languagesFrom(this.i18n.current));
    } catch (error) {
      this.logger.warn('geocoding failed', { error });
      await this.chat.say(this.i18n.t('commands.geocoderDown'));
      return;
    }
    const { choices, auto, guessed } = timeZoneChoices(results, argument);
    if (!choices.length) {
      await this.chat.say(this.i18n.t('commands.cityNotFound', { city: argument }));
      return;
    }
    if (auto && !guessed)
      return this.setTimeZone(auto, choices.length === 1 ? choices[0].label : argument);
    if (auto) {
      await this.setTimeZone(auto, choices[0].label);
      await this.chat.sayHtml(
        this.i18n.t('commands.wrongCity'),
        timeZoneZoneKeyboard(choices.slice(1))
      );
      return;
    }
    await this.chat.sayHtml(
      this.i18n.t('commands.whichCity', { city: escapeHtml(argument) }),
      timeZoneZoneKeyboard(choices)
    );
  }

  /** A `tz:<id>:<value>` button: `z` with a zone sets it; anything else is outdated. */
  public async onButton(messageId: number, id: string, value: string): Promise<void> {
    await this.chat.editButtons(messageId);
    if (id === 'z' && isTimeZone(value)) await this.setTimeZone(value, null);
    else await this.chat.say(this.i18n.t('commands.outdated'));
  }
}
