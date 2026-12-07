import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GeocodingClient } from '../../../../clients/GeocodingClient';
import { BestEffort } from '../../../../core/BestEffort';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { Interactions } from '../../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { ScheduledTaskStore } from '../../../../services/schedule/ScheduledTaskStore';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import { DEFAULT_TIME_ZONE } from '../../../../utils/Settings';
import { callbackData } from '../../../../utils/telegram/TelegramFormat';
import { timeZoneKeyboard } from '../../../../utils/settings/TimeZoneKeyboards';
import type { GeocodedPlace } from '../../../../utils/settings/TimeZones';
import { WorkerSettings } from '../WorkerSettings';
import { WorkerState } from '../../session/WorkerState';
import { WorkerTimeZone } from '../WorkerTimeZone';

/** 16:00 UTC: 17:00 in Warsaw, 18:00 in Kyiv, 10:00 in Chicago. */
const NOW = Date.parse('2026-12-02T16:00:00Z');
const WARSAW_TIME = '17:00';
const KYIV_TIME = '18:00';
const CHICAGO_TIME = '10:00';
const KYIV = 'Europe/Kyiv';
const CHICAGO = 'America/Chicago';
const INDIANA = 'America/Indiana/Indianapolis';
const NEW_YORK = 'America/New_York';
const PENDING_ID = 'p1';
const MESSAGE_ID = 42;
const SERIES_MOVED = 3;
const BIG_CITY = 1_700_000;
const TOWN = 14_000;
const MID_CITY = 150_000;

const WARSAW_PL: GeocodedPlace = {
  name: 'Warsaw',
  country: 'Poland',
  timezone: DEFAULT_TIME_ZONE,
  population: BIG_CITY,
};
const WARSAW_US: GeocodedPlace = {
  name: 'Warsaw',
  admin1: 'Indiana',
  country: 'United States',
  timezone: INDIANA,
  population: TOWN,
};
const SPRINGFIELD_IL: GeocodedPlace = {
  name: 'Springfield',
  admin1: 'Illinois',
  country: 'United States',
  timezone: CHICAGO,
  population: MID_CITY,
};
const SPRINGFIELD_MA: GeocodedPlace = {
  name: 'Springfield',
  admin1: 'Massachusetts',
  country: 'United States',
  timezone: NEW_YORK,
  population: MID_CITY,
};
const KYIV_UA: GeocodedPlace = { name: 'Kyiv', country: 'Ukraine', timezone: KYIV };
const label = (place: GeocodedPlace) =>
  [place.name, place.admin1, place.country].filter(Boolean).join(', ');

describe('WorkerTimeZone (/timezone in the worker)', () => {
  let state: WorkerState;
  let settings: MockProxy<WorkerSettings>;
  let geocoding: MockProxy<GeocodingClient>;
  let scheduled: MockProxy<ScheduledTaskStore>;
  let interactions: MockProxy<Interactions>;
  let chat: MockProxy<Chat>;
  let bestEffort: MockProxy<BestEffort>;
  let zone: OwnerTimeZone;
  let i18n: Translator;
  let timeZone: WorkerTimeZone;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    state = new WorkerState();
    settings = mock<WorkerSettings>();
    geocoding = mock<GeocodingClient>();
    scheduled = mock<ScheduledTaskStore>();
    interactions = mock<Interactions>();
    chat = mock<Chat>();
    bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    i18n = container.get(Translator);
    zone = new OwnerTimeZone(i18n);
    container.bind(WorkerState).toInstance(state);
    container.bind(WorkerSettings).toInstance(settings);
    container.bind(GeocodingClient).toInstance(geocoding);
    container.bind(ScheduledTaskStore).toInstance(scheduled);
    container.bind(Interactions).toInstance(interactions);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(Chat).toInstance(chat);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(WorkerTimeZone).toSelf();
    timeZone = container.get(WorkerTimeZone);
  });

  afterEach(useRealTimers);

  const setText = (zoneName: string, time: string, place = '', moved = '') =>
    i18n.t('worker.timeZoneSet', { timeZone: zoneName, place, time, moved });

  it('no argument: the current zone and the local time there', async () => {
    await timeZone.command('  ');

    expect(chat.say).toHaveBeenCalledWith(
      i18n.t('worker.timeZoneCurrent', { timeZone: DEFAULT_TIME_ZONE, time: WARSAW_TIME })
    );
    expect(settings.saveMetaQuietly).not.toHaveBeenCalled();
  });

  it('an IANA name: saved, Claude gets a note, the recurring series move, the owner is told', async () => {
    scheduled.retimeAll.mockResolvedValue(SERIES_MOVED);

    await timeZone.command(KYIV);

    expect(state.meta?.timeZone).toBe(KYIV);
    expect(settings.saveMetaQuietly).toHaveBeenCalled();
    expect(state.notesForClaude).toHaveLength(1);
    expect(state.notesForClaude[0]).toContain(KYIV);
    expect(scheduled.retimeAll).toHaveBeenCalledWith(KYIV);
    expect(geocoding.searchPlaces).not.toHaveBeenCalled();
    expect(chat.say).toHaveBeenCalledWith(
      setText(KYIV, KYIV_TIME, '', i18n.t('worker.timeZoneSeriesMoved', { count: SERIES_MOVED }))
    );
  });

  it('the series could not be moved (best effort failed): the zone is set all the same', async () => {
    bestEffort.run.mockResolvedValue(undefined);

    await timeZone.command(KYIV);

    expect(chat.say).toHaveBeenCalledWith(setText(KYIV, KYIV_TIME));
  });

  it('the geocoder is down: said, nothing changes', async () => {
    geocoding.searchPlaces.mockRejectedValue(new Error('down'));

    await timeZone.command('Warsaw');

    expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.geocoderDown'));
    expect(state.meta).toBeNull();
  });

  it('no such city: said, nothing changes', async () => {
    geocoding.searchPlaces.mockResolvedValue([]);

    await timeZone.command('Atlantis');

    expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.cityNotFound', { query: 'Atlantis' }));
    expect(state.meta).toBeNull();
  });

  it('one city: its zone with its name', async () => {
    geocoding.searchPlaces.mockResolvedValue([KYIV_UA]);

    await timeZone.command('Kyiv');

    expect(geocoding.searchPlaces).toHaveBeenCalledWith('Kyiv', expect.any(Array));
    expect(state.meta?.timeZone).toBe(KYIV);
    expect(state.notesForClaude[0]).toContain(label(KYIV_UA));
    expect(chat.say).toHaveBeenCalledWith(setText(KYIV, KYIV_TIME, ` (${label(KYIV_UA)})`));
  });

  it('several places in one zone: the zone, named by the query', async () => {
    const other = { ...KYIV_UA, admin1: 'Kyiv Oblast' };
    geocoding.searchPlaces.mockResolvedValue([KYIV_UA, other]);

    await timeZone.command('Kyiv');

    expect(chat.say).toHaveBeenCalledWith(setText(KYIV, KYIV_TIME, ' (Kyiv)'));
  });

  it('one place far bigger than the rest: taken, the others a button away', async () => {
    interactions.newPendingId.mockReturnValue(PENDING_ID);
    geocoding.searchPlaces.mockResolvedValue([WARSAW_US, WARSAW_PL]);

    await timeZone.command('Warsaw');

    expect(state.meta?.timeZone).toBe(DEFAULT_TIME_ZONE);
    expect(chat.call).toHaveBeenCalledWith('sendMessage', {
      text: setText(DEFAULT_TIME_ZONE, WARSAW_TIME, ` (${label(WARSAW_PL)})`),
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: i18n.t('worker.wrongCity'),
              callback_data: callbackData('tz', PENDING_ID, 'more'),
            },
          ],
        ],
      },
    });

    await timeZone.onButton(MESSAGE_ID, PENDING_ID, 'more');

    expect(chat.editButtons).toHaveBeenCalledWith(MESSAGE_ID);
    expect(chat.sayHtml).toHaveBeenCalledWith(
      i18n.t('worker.whichCity'),
      timeZoneKeyboard(PENDING_ID, [
        { label: label(WARSAW_PL), timeZone: DEFAULT_TIME_ZONE, population: BIG_CITY },
        { label: label(WARSAW_US), timeZone: INDIANA, population: TOWN },
      ])
    );
  });

  it('similar places in different zones: a question with a button per city', async () => {
    interactions.newPendingId.mockReturnValue(PENDING_ID);
    geocoding.searchPlaces.mockResolvedValue([SPRINGFIELD_IL, SPRINGFIELD_MA]);

    await timeZone.command('Springfield');

    expect(state.meta).toBeNull();
    const [html, keyboard] = chat.sayHtml.mock.calls[0];
    expect(html).toBe(i18n.t('worker.severalCities', { query: 'Springfield' }));
    expect(keyboard?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
      callbackData('tz', PENDING_ID, '0'),
      callbackData('tz', PENDING_ID, '1'),
    ]);

    await timeZone.onButton(MESSAGE_ID, PENDING_ID, '0');

    expect(state.meta?.timeZone).toBe(CHICAGO);
    expect(chat.say).toHaveBeenCalledWith(
      setText(CHICAGO, CHICAGO_TIME, ` (${label(SPRINGFIELD_IL)})`)
    );

    // The question is answered: a second press is stale
    await timeZone.onButton(MESSAGE_ID, PENDING_ID, '1');
    expect(chat.say).toHaveBeenLastCalledWith(i18n.t('worker.questionStale'));
    expect(state.meta?.timeZone).toBe(CHICAGO);
  });

  it('the query is escaped in the question', async () => {
    interactions.newPendingId.mockReturnValue(PENDING_ID);
    const query = 'A&B';
    geocoding.searchPlaces.mockResolvedValue([
      { ...SPRINGFIELD_IL, name: query },
      { ...SPRINGFIELD_MA, name: query },
    ]);

    await timeZone.command(query);

    expect(chat.sayHtml).toHaveBeenCalledWith(
      i18n.t('worker.severalCities', { query: 'A&amp;B' }),
      expect.anything()
    );
  });

  it('a button of an unknown question (another run): stale', async () => {
    await timeZone.onButton(MESSAGE_ID, PENDING_ID, 'more');

    expect(chat.editButtons).toHaveBeenCalledWith(MESSAGE_ID);
    expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.questionStale'));
    expect(state.meta).toBeNull();
  });
});
