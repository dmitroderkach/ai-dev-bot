/** Ported from recurrence.test.mjs (expectations unchanged). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import {
  describeRule,
  fireSeries,
  nextOccurrence,
  normalizeRule,
  upcoming,
  wallToUtc,
} from '../Recurrence';
import type { RepeatRule } from '../../types/scheduled';
import { createTranslator } from '../../test-utils';

/** The normalized rule of a valid input (the test inputs are valid). */
const ruleOf = (input: unknown): RepeatRule => normalizeRule(input).rule as RepeatRule;

/** Shared with terraform/lambda/tests/test_dev_bot_scheduled.py (dev-bot's Python implementation). */
const vectors = JSON.parse(
  readFileSync(new URL('../../../recurrence.vectors.json', import.meta.url), 'utf8')
);

test('shared vectors: next occurrences', () => {
  for (const c of vectors.next) {
    let afterDate = null;
    for (const expected of c.expect) {
      const got = nextOccurrence(c.rule, {
        afterDate,
        notBefore: c.notBefore ? Date.parse(c.notBefore) : null,
        zone: c.zone,
        exceptions: c.exceptions,
      });
      assert.deepEqual(got, expected, c.name);
      if (!got) break;
      afterDate = got.date;
    }
  }
});

test('shared vectors: the minute tick of a series', () => {
  for (const c of vectors.fire) {
    const got = fireSeries(c.record, Date.parse(c.now), c.zone);
    assert.deepEqual(
      {
        fire: got.fire,
        changed: got.changed,
        finished: Boolean(got.finished),
        missed: got.missed ?? 0,
        record: JSON.parse(JSON.stringify(got.record)),
      },
      c.expect,
      c.name
    );
  }
});

test('the vectors cover the DST gap, the overlap, month ends and a zone change', () => {
  const names = [...vectors.next, ...vectors.fire].map((c) => c.name).join('\n');
  for (const part of ['DST gap', 'DST overlap', 'last day', 'Feb 29', 'zone changed', 'outage']) {
    assert.match(names, new RegExp(part));
  }
});

test('wallToUtc: fold=0 in a gap and in an overlap', () => {
  assert.equal(
    new Date(Number(wallToUtc('2027-03-28', '02:30', 'Europe/Warsaw'))).toISOString(),
    '2027-03-28T01:30:00.000Z'
  );
  assert.equal(
    new Date(Number(wallToUtc('2027-10-31', '02:30', 'Europe/Warsaw'))).toISOString(),
    '2027-10-31T00:30:00.000Z'
  );
  assert.equal(wallToUtc('2027-02-30', '02:30', 'Europe/Warsaw'), null);
});

test('normalizeRule: defaults and errors', () => {
  assert.deepEqual(ruleOf({ freq: 'weekly', time: '09:00', start: '2026-12-02' }), {
    freq: 'weekly',
    interval: 1,
    time: '09:00',
    start: '2026-12-02',
    byWeekday: ['WE'],
  });
  assert.equal(ruleOf({ freq: 'monthly', time: '09:00', start: '2026-12-31' }).byMonthDay, 31);
  assert.deepEqual(
    ruleOf({ freq: 'weekly', byWeekday: ['th', 'MO'], time: '09:00', start: '2026-12-02' })
      .byWeekday,
    ['MO', 'TH']
  );
  const errors = [
    { freq: 'hourly', time: '09:00', start: '2026-12-02' },
    { freq: 'daily', time: '9:00', start: '2026-12-02' },
    { freq: 'daily', time: '24:00', start: '2026-12-02' },
    { freq: 'daily', time: '09:00', start: '2026-02-30' },
    { freq: 'daily', interval: 0, time: '09:00', start: '2026-12-02' },
    { freq: 'daily', time: '09:00', start: '2026-12-02', until: '2026-12-01' },
    { freq: 'daily', time: '09:00', start: '2026-12-02', count: 0 },
    { freq: 'daily', time: '09:00', start: '2026-12-02', byWeekday: ['MO'] },
    { freq: 'weekly', time: '09:00', start: '2026-12-02', byWeekday: ['XX'] },
    { freq: 'monthly', time: '09:00', start: '2026-12-02', byMonthDay: 0 },
    null,
  ];
  for (const input of errors) assert.ok(normalizeRule(input).error, JSON.stringify(input));
});

test('describeRule: the owner sees the rule in words (English by default)', () => {
  const english = createTranslator();
  const r = (input: Record<string, unknown>) =>
    describeRule(english, ruleOf({ time: '09:00', start: '2026-12-07', ...input }));
  assert.equal(r({ freq: 'daily' }), 'daily at 09:00');
  assert.equal(r({ freq: 'daily', interval: 3 }), 'every 3 days at 09:00');
  assert.equal(r({ freq: 'weekly' }), 'every Monday at 09:00');
  assert.equal(
    r({ freq: 'weekly', byWeekday: ['MO', 'TU', 'WE', 'TH', 'FR'] }),
    'every weekday at 09:00'
  );
  assert.equal(
    r({ freq: 'weekly', byWeekday: ['TU', 'TH'], interval: 2 }),
    'every 2 weeks: Tue, Thu at 09:00'
  );
  assert.equal(r({ freq: 'monthly', byMonthDay: -1 }), 'monthly on the last day at 09:00');
  assert.equal(r({ freq: 'monthly', byMonthDay: 1 }), 'monthly on day 1 at 09:00');
  assert.equal(r({ freq: 'yearly' }), 'yearly on 07.12 at 09:00');
  assert.equal(
    r({ freq: 'daily', until: '2027-01-31', count: 21 }),
    'daily at 09:00, until 31.01.2027, 21 times'
  );
  assert.equal(r({ freq: 'daily', count: 1 }), 'daily at 09:00, 1 time');
});

test('describeRule in Ukrainian: the words and plural forms as before', () => {
  const ukrainian = createTranslator('uk');
  const r = (input: Record<string, unknown>) =>
    describeRule(ukrainian, ruleOf({ time: '09:00', start: '2026-12-07', ...input }));
  assert.equal(r({ freq: 'daily' }), 'щодня о 09:00');
  assert.equal(r({ freq: 'daily', interval: 3 }), 'кожні 3 дні о 09:00');
  assert.equal(r({ freq: 'daily', interval: 5 }), 'кожні 5 днів о 09:00');
  assert.equal(r({ freq: 'weekly' }), 'щопонеділка о 09:00');
  assert.equal(r({ freq: 'weekly', byWeekday: ['FR'] }), "щоп'ятниці о 09:00");
  assert.equal(r({ freq: 'weekly', byWeekday: ['MO', 'TU', 'WE', 'TH', 'FR'] }), 'щобудня о 09:00');
  assert.equal(
    r({ freq: 'weekly', byWeekday: ['TU', 'TH'], interval: 2 }),
    'кожні 2 тижні: вт, чт о 09:00'
  );
  assert.equal(r({ freq: 'monthly', byMonthDay: -1 }), 'щомісяця в останній день о 09:00');
  assert.equal(r({ freq: 'monthly', byMonthDay: 1 }), 'щомісяця 1-го числа о 09:00');
  assert.equal(r({ freq: 'yearly' }), 'щороку 07.12 о 09:00');
  assert.equal(
    r({ freq: 'daily', until: '2027-01-31', count: 21 }),
    'щодня о 09:00, до 31.01.2027, 21 раз'
  );
});

test('Ukrainian plural forms (Intl.PluralRules) match the old rule', () => {
  const ukrainian = createTranslator('uk');
  assert.deepEqual(
    [1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 111].map((n) =>
      ukrainian.plural('scheduled.everyDays', n).split(' ').pop()
    ),
    ['день', 'дні', 'дні', 'днів', 'днів', 'днів', 'днів', 'день', 'дні', 'днів', 'днів']
  );
});

test('upcoming: the next dates for the confirmation, after now', () => {
  const rule = ruleOf({ freq: 'weekly', time: '09:00', start: '2026-12-01' });
  assert.deepEqual(
    upcoming(rule, { zone: 'Europe/Warsaw', notBefore: Date.parse('2026-12-08T09:00:00Z') }).map(
      (o) => o.date
    ),
    ['2026-12-15', '2026-12-22', '2026-12-29']
  );
  const once = ruleOf({ freq: 'daily', time: '09:00', start: '2026-12-01', count: 1 });
  assert.equal(
    upcoming({ ...once, until: '2026-12-02' }, { zone: 'Europe/Warsaw', notBefore: 0 }).length,
    2
  );
});
