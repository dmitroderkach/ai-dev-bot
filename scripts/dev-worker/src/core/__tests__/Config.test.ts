import { describe, expect, it } from 'vitest';
import { Config } from '../Config';
import { AppInitializationError } from '../../errors/AppInitializationError';

const IDLE_SECONDS = 600;

describe('Config', () => {
  it('required: the value, or AppInitializationError when missing or empty', () => {
    const config = new Config({ A: 'x', EMPTY: '' });
    expect(config.required('A')).toBe('x');
    expect(() => config.required('EMPTY')).toThrow(AppInitializationError);
    expect(() => config.required('MISSING')).toThrow(/MISSING/);
  });

  it('string: the value or the fallback', () => {
    const config = new Config({ A: 'x', EMPTY: '' });
    expect(config.string('A', 'y')).toBe('x');
    expect(config.string('EMPTY', 'y')).toBe('y');
    expect(config.string('MISSING')).toBeUndefined();
  });

  it('number: parsed, the fallback, or a start failure', () => {
    const config = new Config({ N: String(IDLE_SECONDS), BAD: 'ten' });
    expect(config.number('N', 1)).toBe(IDLE_SECONDS);
    expect(config.number('MISSING', 1)).toBe(1);
    expect(() => config.number('BAD', 1)).toThrow(AppInitializationError);
  });

  it('secretValues: the values of the names that look like a credential', () => {
    const TOKEN = 'a-token-of-some-length';
    expect(new Config({ GH_TOKEN: TOKEN, NAME: 'x', EMPTY_TOKEN: '' }).secretValues()).toEqual([
      TOKEN,
    ]);
  });

  it('flag and list', () => {
    const config = new Config({ F: 'TRUE', N: '0', L: ' a, ,b ' });
    expect(config.flag('F')).toBe(true);
    expect(config.flag('N')).toBe(false);
    expect(config.flag('MISSING', true)).toBe(true);
    expect(config.list('L')).toEqual(['a', 'b']);
    expect(config.list('MISSING')).toEqual([]);
  });
});
