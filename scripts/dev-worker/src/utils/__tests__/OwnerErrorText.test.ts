import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../test-utils';
import { ownerReason } from '../OwnerErrorText';

const english = createTranslator();
const ukrainian = createTranslator('uk');

describe('ownerReason: what the owner reads instead of a raw error', () => {
  it('never shows the raw text', () => {
    const raw = '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null';
    expect(ownerReason(english, [raw])).toBe('internal error (details in the logs)');
    expect(
      ownerReason(english, new Error(`TypeError: x is undefined\n    at foo (/opt/a.js:1:2)`))
    ).not.toMatch(/TypeError|at foo/);
  });

  it('names the common causes in plain words', () => {
    const reason = (error: unknown) => ownerReason(english, error);
    expect(reason(new Error('connect ETIMEDOUT 1.2.3.4:443'))).toMatch(/^did not answer in time/);
    expect(reason(new Error('fetch failed'))).toMatch(/^the connection broke/);
    expect(reason('HTTP 429 Too Many Requests')).toMatch(/^too many requests/);
    expect(reason('API Error: 529 overloaded_error')).toMatch(/^the service is overloaded/);
    expect(reason('502 Bad Gateway')).toMatch(/^the service is temporarily unavailable/);
    const denied = Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' });
    expect(reason(denied)).toMatch(/^no access/);
    expect(reason(new Error('NoSuchKey: state/meta.json'))).toMatch(/^not found/);
    expect(reason(new Error('ENOSPC: no space left on device'))).toMatch(/^out of disk space/);
    expect(reason(['Prompt is too long'])).toMatch(/^the context is full/);
  });

  it('speaks the chat language', () => {
    expect(ownerReason(ukrainian, ['[ede_diagnostic]'])).toBe('внутрішня помилка (деталі в логах)');
    expect(ownerReason(ukrainian, new Error('fetch failed'))).toBe(
      "обрив зв'язку (деталі в логах)"
    );
  });
});
