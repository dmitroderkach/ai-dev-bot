/**
 * The owner's working time zone (/timezone): valid IANA names, the choices of a geocoding answer, the owner's local
 * date and time in the notes for Claude.
 */

/** A valid IANA time zone name (`Europe/Kyiv`), as the runtime knows them. */
export function isTimeZone(name: unknown): boolean {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(String(name ?? ''))) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: String(name) });
    return true;
  } catch {
    return false;
  }
}

/** Lower case without diacritics and with one apostrophe: "Kraków" = "krakow". */
const normalise = (text: unknown): string =>
  String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');

/** One place of a geocoding answer (Open-Meteo), with its names in other languages. */
export interface GeocodedPlace {
  id?: number;
  name?: string;
  names?: string[];
  admin1?: string;
  country?: string;
  timezone?: string;
  population?: number;
}

const TIME_ZONE_CHOICES_MAX = 4;
const DOMINANT_POPULATION = 10000;
const DOMINANT_FACTOR = 10;

/**
 * Time zone choices of a geocoding answer for `query`: only exact name matches, one per place, the largest first, at
 * most four. `auto` is the zone when all of them share it (no question needed), else null.
 */
export function timeZoneChoices(
  results: GeocodedPlace[] | null | undefined,
  query: string
): { choices: TimeZoneChoice[]; auto: string | null; guessed: boolean } {
  const wanted = normalise(query);
  const seen = new Set<string>();
  const choices: (TimeZoneChoice & { population: number })[] = [];
  for (const result of results ?? []) {
    const names = [result?.name, ...(result?.names ?? [])].map(normalise);
    if (!result?.timezone || !names.includes(wanted)) continue;
    const label = [result.name, result.admin1, result.country].filter(Boolean).join(', ');
    if (seen.has(label)) continue;
    seen.add(label);
    choices.push({ label, timeZone: result.timezone, population: result.population ?? 0 });
  }
  choices.sort((a, b) => b.population - a.population);
  const top = choices.slice(0, TIME_ZONE_CHOICES_MAX);
  const zones = new Set(top.map((choice) => choice.timeZone));
  if (!top.length) return { choices: top, auto: null, guessed: false };
  if (zones.size === 1) return { choices: top, auto: top[0]?.timeZone ?? null, guessed: false };
  // One place far bigger than the rest (Warsaw, Poland vs the US towns): take it, the others stay one button away
  const [first, second] = top;
  const dominant =
    first.population >= DOMINANT_POPULATION &&
    first.population >= DOMINANT_FACTOR * (second.population || 0);
  return { choices: top, auto: dominant ? first.timeZone : null, guessed: dominant };
}

/** "Monday, 16 November 2026, 21:40 (Europe/Warsaw)": the owner's local date and time. */
export function localNow(now: number | Date, timeZone: string): string {
  const text = new Date(now).toLocaleString('en-GB', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${text} (${timeZone})`;
}

/** A city choice of `/timezone`. */
export interface TimeZoneChoice {
  label: string;
  timeZone: string;
  population?: number;
}
