import { describe, expect, it } from 'vitest';
import {
  BUSY_REFRESH_MS,
  busyMarkerAction,
  leftoverClaudePids,
  tooBigToResume,
  type ProcReader,
} from '../FastLaneInvocations';

describe('FastLaneInvocations', () => {
  const NOW = new Date('2026-11-17T16:09:00Z');

  const RESUME_LIMIT = 2 * 1024 * 1024;

  const SELF_PID = 100;

  const PARENT_PID = 1;

  it('does not resume a transcript over the limit', () => {
    expect(tooBigToResume(RESUME_LIMIT)).toBe(false);
    expect(tooBigToResume(RESUME_LIMIT + 1)).toBe(true);
  });

  it('busy marker: put when marking or stale, delete when idle, nothing otherwise', () => {
    const now = NOW.getTime();
    expect(busyMarkerAction({ busy: true, markedAt: null, now })).toBe('put');
    expect(busyMarkerAction({ busy: true, markedAt: now - BUSY_REFRESH_MS, now })).toBe('put');
    expect(busyMarkerAction({ busy: true, markedAt: now - 1, now })).toBeNull();
    expect(busyMarkerAction({ busy: false, markedAt: now, now })).toBe('delete');
    expect(busyMarkerAction({ busy: false, markedAt: null, now })).toBeNull();
  });

  it('finds only Claude Code processes descending from the handler, never another one on the machine', () => {
    const procs: Record<number, { ppid: number; cmdline: string }> = {
      200: { ppid: SELF_PID, cmdline: '/usr/local/bin/claude\0--print' },
      201: { ppid: 200, cmdline: 'node\0/opt/node_modules/@anthropic-ai/claude-agent-sdk/cli.js' },
      300: { ppid: PARENT_PID, cmdline: '/usr/local/bin/claude' },
      400: { ppid: SELF_PID, cmdline: 'node\0other.js' },
    };
    const proc: ProcReader = {
      list: () => ['self', ...Object.keys(procs), String(SELF_PID)],
      cmdline: (pid) => procs[pid]?.cmdline ?? null,
      ppid: (pid) => procs[pid]?.ppid ?? null,
    };
    expect(leftoverClaudePids(proc, { self: SELF_PID, parent: PARENT_PID })).toEqual([200, 201]);
  });

  it('leaves another Claude Code on the machine alone and kills nothing without parent information', () => {
    const tree: Record<number, string> = {
      1: 'node\0/opt/dev-worker/fast-lane.mjs\0',
      7: '/var/runtime/init\0',
      40: '/opt/dev-worker/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude\0--output-format\0',
      41: 'claude\0--resume\0x\0',
      42: 'node\0/opt/dev-worker/node_modules/@anthropic-ai/claude-agent-sdk/cli.js\0',
      43: '',
      50: '/opt/dev-worker/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude\0',
      60: '/opt/dev-worker/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude\0',
      61: 'claude\0--resume\0y\0',
      70: 'node\0/opt/dev-worker/worker.mjs\0',
    };
    const parents: Record<number, number> = {
      1: 0,
      7: 0,
      40: 1,
      41: 40,
      42: 1,
      43: 1,
      50: 7,
      60: 70,
      61: 60,
      70: 7,
    };
    const proc: ProcReader = {
      list: () => [...Object.keys(tree), 'self', 'cpuinfo'],
      cmdline: (pid) => tree[pid] ?? null,
      ppid: (pid) => parents[pid] ?? null,
    };
    expect(leftoverClaudePids(proc, { self: 1, parent: 50 })).toEqual([40, 41, 42]);
    expect(leftoverClaudePids({ list: proc.list, cmdline: proc.cmdline }, { self: 1 })).toEqual([]);
  });
});
