import { describe, expect, it } from 'vitest';
import { ownerReason, UNKNOWN_REASON } from '../OwnerErrorText';

describe('ownerReason: what the owner reads instead of a raw error', () => {
  it('never shows the raw text', () => {
    const raw = '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null';
    expect(ownerReason([raw])).toBe(`${UNKNOWN_REASON} (деталі в логах)`);
    expect(
      ownerReason(new Error(`TypeError: x is undefined\n    at foo (/opt/a.js:1:2)`))
    ).not.toMatch(/TypeError|at foo/);
  });

  it('names the common causes in plain words', () => {
    expect(ownerReason(new Error('connect ETIMEDOUT 1.2.3.4:443'))).toMatch(/^не відповіло вчасно/);
    expect(ownerReason(new Error('fetch failed'))).toMatch(/^обрив зв'язку/);
    expect(ownerReason('HTTP 429 Too Many Requests')).toMatch(/^забагато запитів/);
    expect(ownerReason('API Error: 529 overloaded_error')).toMatch(/^сервіс перевантажений/);
    expect(ownerReason('502 Bad Gateway')).toMatch(/^сервіс тимчасово недоступний/);
    const denied = Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' });
    expect(ownerReason(denied)).toMatch(/^немає доступу/);
    expect(ownerReason(new Error('NoSuchKey: state/meta.json'))).toMatch(/^не знайдено/);
    expect(ownerReason(new Error('ENOSPC: no space left on device'))).toMatch(/^закінчилось місце/);
    expect(ownerReason(['Prompt is too long'])).toMatch(/^контекст переповнений/);
  });
});
