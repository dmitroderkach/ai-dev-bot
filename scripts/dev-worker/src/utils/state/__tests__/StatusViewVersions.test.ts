import { describe, expect, it } from 'vitest';
import { LANGUAGES, type Language } from '../../../constants/i18n';
import { createTranslator } from '../../../test-utils';
import { mergeStatus, renderStatus, versionsLine, type StatusRecord } from '../StatusView';

/** The flags of the chat languages as the /language buttons show them. */
const FLAGS: Record<Language, string> = { en: '🇬🇧', uk: '🇺🇦', pl: '🇵🇱' };
const PLATFORM = 'v1.0.0-rc.11';
const OLDER = 'v1.0.0-rc.9';
const NEWER = 'v1.0.0-rc.11';
const COMMIT = 'f59a368';

const en = createTranslator();
const lastLine = (record: StatusRecord, language: Language = 'en') =>
  renderStatus(createTranslator(language), record).split('\n').at(-1);

describe('StatusView: the chat language flag and the versions', () => {
  it('the first character is the flag of the chat language, before the candidate mark and the state', () => {
    for (const language of LANGUAGES) {
      const i18n = createTranslator(language);
      expect(renderStatus(i18n, { worker: { state: 'running', model: 'opus' } })).toMatch(
        new RegExp(`^${FLAGS[language]}🟢 opus · `, 'u')
      );
      expect(
        renderStatus(i18n, { worker: { state: 'busy', model: 'opus', candidate: 'tag' } })
      ).toMatch(new RegExp(`^${FLAGS[language]}🧪🔵`, 'u'));
    }
  });

  it('no version known: no versions line, the time zone line stays the last one', () => {
    expect(versionsLine(en, {})).toBeNull();
    expect(versionsLine(en, null)).toBeNull();
    expect(lastLine({ shared: { timeZone: 'Europe/Warsaw' } })).toBe('🕐 Europe/Warsaw');
  });

  it('only the platform version (no image carries one yet)', () => {
    expect(lastLine({ shared: { platform: PLATFORM } })).toBe(`🧩 Platform ${PLATFORM}`);
  });

  it('a running worker on an older image: its own version and the next start’s', () => {
    const record: StatusRecord = {
      worker: { state: 'running', version: OLDER },
      shared: { platform: PLATFORM, nextWorkerVersion: NEWER },
    };
    expect(lastLine(record)).toBe(
      `🧩 Platform ${PLATFORM} · worker ${OLDER} → next start ${NEWER}`
    );
    for (const state of ['busy', 'starting'])
      expect(lastLine({ ...record, worker: { state, version: OLDER } })).toBe(
        `🧩 Platform ${PLATFORM} · worker ${OLDER} → next start ${NEWER}`
      );
    expect(lastLine(record, 'uk')).toBe(
      `🧩 Платформа ${PLATFORM} · воркер ${OLDER} → з наступного старту ${NEWER}`
    );
    expect(lastLine(record, 'pl')).toBe(
      `🧩 Platforma ${PLATFORM} · worker ${OLDER} → od następnego startu ${NEWER}`
    );
  });

  it('a running worker on the image published last: no arrow', () => {
    expect(
      lastLine({
        worker: { state: 'busy', version: NEWER },
        shared: { platform: PLATFORM, nextWorkerVersion: NEWER },
      })
    ).toBe(`🧩 Platform ${PLATFORM} · worker ${NEWER}`);
  });

  it('a running worker, the next start’s version unknown: its own', () => {
    expect(
      lastLine({ worker: { state: 'running', version: OLDER }, shared: { platform: PLATFORM } })
    ).toBe(`🧩 Platform ${PLATFORM} · worker ${OLDER}`);
  });

  it('a stopped worker: only the version its next start runs, a newer one published or not', () => {
    const record: StatusRecord = {
      worker: { state: 'stopped', version: OLDER },
      shared: { platform: PLATFORM, nextWorkerVersion: NEWER },
    };
    expect(lastLine(record)).toBe(`🧩 Platform ${PLATFORM} · worker ${NEWER}`);
    expect(lastLine({ ...record, worker: { state: 'stopping', version: OLDER } })).toBe(
      `🧩 Platform ${PLATFORM} · worker ${NEWER}`
    );
    expect(lastLine({ ...record, worker: { state: 'stopped', version: NEWER } })).toBe(
      `🧩 Platform ${PLATFORM} · worker ${NEWER}`
    );
    expect(lastLine(record, 'uk')).toBe(`🧩 Платформа ${PLATFORM} · воркер ${NEWER}`);
  });

  it('a stopped worker, the next start’s version unknown: the recorded one', () => {
    expect(
      lastLine({ worker: { state: 'stopped', version: OLDER }, shared: { platform: PLATFORM } })
    ).toBe(`🧩 Platform ${PLATFORM} · worker ${OLDER}`);
  });

  it('no worker record yet: the next start’s version', () => {
    expect(lastLine({ shared: { platform: PLATFORM, nextWorkerVersion: NEWER } })).toBe(
      `🧩 Platform ${PLATFORM} · worker ${NEWER}`
    );
  });

  it('a running worker of an image from before the versions: unknown, with the next start’s', () => {
    expect(lastLine({ worker: { state: 'running' }, shared: { nextWorkerVersion: NEWER } })).toBe(
      `🧩 Worker ? → next start ${NEWER}`
    );
  });

  it('the template’s own stack (no platform version): the worker’s build, capitalized', () => {
    const record: StatusRecord = {
      worker: { state: 'running', version: COMMIT },
      shared: { nextWorkerVersion: COMMIT },
    };
    expect(lastLine(record)).toBe(`🧩 Worker ${COMMIT}`);
    expect(lastLine(record, 'uk')).toBe(`🧩 Воркер ${COMMIT}`);
  });

  it('the platform as the fast lane wrote it, whatever a running worker with an older environment writes after it', () => {
    let record = mergeStatus(null, {
      lane: 'fastLane',
      figures: { model: 'sonnet' },
      shared: { platform: PLATFORM, nextWorkerVersion: NEWER },
    });
    // The worker writes its section and the shared figures it has, never the platform (its task keeps an older env)
    record = mergeStatus(record, {
      lane: 'worker',
      figures: { state: 'running', version: OLDER },
      shared: { timeZone: 'Europe/Warsaw' },
    });
    expect(lastLine(record)).toBe(
      `🧩 Platform ${PLATFORM} · worker ${OLDER} → next start ${NEWER}`
    );
  });
});
