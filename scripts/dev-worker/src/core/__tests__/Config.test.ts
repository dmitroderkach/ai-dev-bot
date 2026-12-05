import { describe, expect, it } from 'vitest';
import { Config } from '../Config.js';
import { AppInitializationError } from '../../errors/AppInitializationError.js';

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

  it('flag and list', () => {
    const config = new Config({ F: 'TRUE', N: '0', L: ' a, ,b ' });
    expect(config.flag('F')).toBe(true);
    expect(config.flag('N')).toBe(false);
    expect(config.flag('MISSING', true)).toBe(true);
    expect(config.list('L')).toEqual(['a', 'b']);
    expect(config.list('MISSING')).toEqual([]);
  });
});
