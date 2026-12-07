import { inject, injectable } from '../../di/decorators';
import { Translator } from '../../i18n/Translator';
import { DEFAULT_TIME_ZONE } from '../../utils/Settings';

/** The owner's working time zone (state/settings.json `shared.timeZone`) as the lane last read it. */
@injectable()
export class OwnerTimeZone {
  private zone: string = DEFAULT_TIME_ZONE;

  constructor(@inject(Translator) private readonly i18n: Translator) {}

  public get(): string {
    return this.zone;
  }

  public set(zone: string | null | undefined): void {
    this.zone = zone || DEFAULT_TIME_ZONE;
  }

  /** "HH:MM:SS" style local time of `date` for the owner: the chat language's format, always on a 24-hour clock. */
  public time(date: Date, options: Intl.DateTimeFormatOptions = {}): string {
    return date.toLocaleTimeString(this.i18n.locale, {
      timeZone: this.zone,
      hourCycle: 'h23',
      ...options,
    });
  }
}
