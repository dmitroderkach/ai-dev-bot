import { describe, expect, it } from 'vitest';
import { Limiter } from '../Limiter';

const MAX = 2;

describe('Limiter', () => {
  it('runs at most MAX tasks at once, the waiting ones in order, a first one before them', async () => {
    const limiter = new Limiter(MAX);
    const started: string[] = [];
    const finish: Record<string, () => void> = {};
    const task = (name: string) => () => {
      started.push(name);
      return new Promise<string>((resolve) => (finish[name] = () => resolve(name)));
    };
    const a = limiter.run(task('a'));
    const b = limiter.run(task('b'));
    const c = limiter.run(task('c'));
    const merge = limiter.run(task('merge'), { first: true });
    expect(started).toEqual(['a', 'b']);
    finish.a();
    await a;
    await Promise.resolve();
    expect(started).toEqual(['a', 'b', 'merge']);
    finish.merge();
    finish.b();
    await Promise.all([merge, b]);
    await Promise.resolve();
    finish.c();
    expect(await c).toBe('c');
  });

  it('a failed task gives its place back', async () => {
    const limiter = new Limiter(1);
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await limiter.run(async () => 'next')).toBe('next');
  });
});
