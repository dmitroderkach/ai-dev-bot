const STEP = 1024;
const TENS = 10;

/** A size as people read it: `12 KB`, `1.4 GB`; `units`: KB, MB, GB in the reader's language. */
export function sizeText(bytes: number, units: string[], locale = 'en'): string {
  let value = bytes / STEP;
  let unit = 0;
  while (value >= STEP && unit < units.length - 1) {
    value /= STEP;
    unit++;
  }
  // "0 KB" would read as nothing saved
  const shown = bytes > 0 && value < 1 ? 1 : value;
  return `${shown.toLocaleString(locale, {
    maximumFractionDigits: shown < TENS && unit > 0 ? 1 : 0,
  })} ${units[unit]}`;
}
