import { inject, injectable } from '../di/decorators';
import { HttpClient } from '../core/HttpClient';
import { HttpError } from '../errors/HttpError';
import type { GeocodedPlace } from '../utils/settings/TimeZones';

/** Open-Meteo geocoding: free, no key, names in any language, the place's IANA time zone in the answer. */
export const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search';
/** Languages searched besides the chat languages (local names of places the owner may type). */
export const GEOCODING_LANGUAGES = [
  'pl',
  'de',
  'fr',
  'es',
  'it',
  'pt',
  'nl',
  'cs',
  'sk',
  'hu',
  'ro',
  'bg',
  'hr',
  'sr',
  'sl',
  'el',
  'tr',
  'lt',
  'lv',
  'et',
  'fi',
  'sv',
  'da',
  'no',
  'he',
  'ja',
  'zh',
  'ko',
];
const RESULTS_PER_LANGUAGE = '10';

/**
 * The city search of `/timezone` (both lanes): Open-Meteo's geocoder, asked in many languages at once, merged by
 * place. A language the geocoder answers with an error counts as no match; a network failure throws.
 */
@injectable()
export class GeocodingClient {
  constructor(@inject(HttpClient) private readonly http: HttpClient) {}

  /**
   * Places named `query`, with their names in every language that found them; `first` (the chat languages, the chat
   * language first) are searched too and the first one's names label the buttons.
   */
  public async searchPlaces(
    query: string,
    first: readonly string[] = []
  ): Promise<GeocodedPlace[]> {
    const languages = [...new Set([...first, ...GEOCODING_LANGUAGES])];
    const answers = await Promise.all(languages.map((language) => this.search(query, language)));
    const places = new Map<number | undefined, { result?: GeocodedPlace; names: Set<string> }>();
    for (const [i, answer] of answers.entries()) {
      for (const result of answer) {
        const place = places.get(result.id) ?? { names: new Set<string>() };
        // The first language with this place (the chat language first) gives the label
        if (!place.result) place.result = result;
        if (result.name) place.names.add(result.name);
        if (i === 0) place.result = result;
        places.set(result.id, place);
      }
    }
    return [...places.values()].map(({ result, names }) => ({ ...result, names: [...names] }));
  }

  private async search(query: string, language: string): Promise<GeocodedPlace[]> {
    const params = new URLSearchParams({ name: query, count: RESULTS_PER_LANGUAGE, language });
    try {
      const response = await this.http.request({
        url: `${GEOCODING_URL}?${params}`,
        attempts: 1,
        service: 'Geocoding',
        operation: 'search',
      });
      return response.json<{ results?: GeocodedPlace[] }>().results ?? [];
    } catch (error) {
      if (error instanceof HttpError) return [];
      throw error;
    }
  }
}
