import { injectable } from '../di/decorators';
import { DEFAULT_TIME_ZONE } from '../utils/Settings';

/** The owner's working time zone (state/settings.json `shared.timeZone`) as the lane last read it. */
@injectable()
export class OwnerTimeZone {
  private zone: string = DEFAULT_TIME_ZONE;

  public get(): string {
    return this.zone;
  }

  public set(zone: string | null | undefined): void {
    this.zone = zone || DEFAULT_TIME_ZONE;
  }

  /** "HH:MM:SS" style local time of `date` for the owner (uk-UA). */
  public time(date: Date, options: Intl.DateTimeFormatOptions = {}): string {
    return date.toLocaleTimeString('uk-UA', { timeZone: this.zone, ...options });
  }
}
