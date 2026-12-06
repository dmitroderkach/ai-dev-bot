/** Cases of the time zone helpers (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isTimeZone, timeZoneChoices } from '../TimeZones';

test('time zones: IANA names; geocoding answers to choices with exact names only', () => {
  assert.equal(isTimeZone('Europe/Kyiv'), true);
  assert.equal(isTimeZone('America/Argentina/Buenos_Aires'), true);
  assert.equal(isTimeZone('Europe/Atlantis'), false);
  assert.equal(isTimeZone('Самбір'), false);
  const sambir = [
    {
      name: 'Самбір',
      admin1: 'Львівська Область',
      country: 'Україна',
      timezone: 'Europe/Kyiv',
      population: 34152,
    },
  ];
  assert.deepEqual(timeZoneChoices(sambir, ' самбір ').auto, 'Europe/Kyiv');
  const paris = timeZoneChoices(
    [
      { name: 'Париж', admin1: 'Іль-де-Франс', country: 'Франція', timezone: 'Europe/Paris' },
      { name: 'Париж', admin1: 'Техас', country: 'США', timezone: 'America/Chicago' },
      { name: 'Парижлє', country: 'Словенія', timezone: 'Europe/Ljubljana' },
    ],
    'Париж'
  );
  assert.equal(paris.auto, null);
  const warsaw = timeZoneChoices(
    [
      {
        name: 'Warsaw',
        admin1: 'Індіана',
        country: 'США',
        timezone: 'America/Indiana/Indianapolis',
        population: 13559,
      },
      {
        name: 'Варшава',
        names: ['Warsaw'],
        country: 'Польща',
        timezone: 'Europe/Warsaw',
        population: 1702139,
      },
    ],
    'Warsaw'
  );
  assert.deepEqual(
    [warsaw.auto, warsaw.guessed, warsaw.choices[0].label],
    ['Europe/Warsaw', true, 'Варшава, Польща']
  );
  assert.deepEqual(
    paris.choices.map((c) => [c.label, c.timeZone]),
    [
      ['Париж, Іль-де-Франс, Франція', 'Europe/Paris'],
      ['Париж, Техас, США', 'America/Chicago'],
    ]
  );
  assert.equal(
    timeZoneChoices(
      [{ name: 'Київ', names: ['Kyiv'], country: 'Україна', timezone: 'Europe/Kyiv' }],
      'kyiv'
    ).auto,
    'Europe/Kyiv'
  );
  assert.equal(
    timeZoneChoices([{ name: 'Краків', names: ['Krakow'], timezone: 'Europe/Warsaw' }], 'Kraków')
      .auto,
    'Europe/Warsaw'
  );
  assert.deepEqual(timeZoneChoices([], 'x'), { choices: [], auto: null, guessed: false });
});
