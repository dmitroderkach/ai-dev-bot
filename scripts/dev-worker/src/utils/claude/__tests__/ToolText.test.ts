import { describe, expect, it } from 'vitest';
import { describeTool } from '../ToolText';

const TOOL_DETAIL_MAX = 120;
const COMMAND = 'npm test';
const FILE = '/repo/src/index.ts';

describe('describeTool', () => {
  it('names the tool with the first line of its main argument', () => {
    expect(describeTool('Bash', { command: `${COMMAND}\necho done` })).toBe(`Bash: ${COMMAND}`);
  });

  it('takes the command before a file path, a pattern, a URL, a description and a path', () => {
    expect(describeTool('X', { file_path: FILE, command: COMMAND })).toBe(`X: ${COMMAND}`);
    expect(describeTool('Read', { file_path: FILE, pattern: '*.ts' })).toBe(`Read: ${FILE}`);
    expect(describeTool('Grep', { pattern: 'TODO', path: 'src' })).toBe('Grep: TODO');
    expect(describeTool('WebFetch', { url: 'https://example.com' })).toBe(
      'WebFetch: https://example.com'
    );
    expect(describeTool('Agent', { description: 'Explore' })).toBe('Agent: Explore');
    expect(describeTool('Glob', { path: 'src' })).toBe('Glob: src');
  });

  it('clips a long argument and shows the bare name without one', () => {
    const long = 'x'.repeat(TOOL_DETAIL_MAX * 2);
    expect(describeTool('Bash', { command: long })).toBe(`Bash: ${long.slice(0, TOOL_DETAIL_MAX)}`);
    expect(describeTool('TodoWrite', { todos: [] })).toBe('TodoWrite');
    expect(describeTool('TodoWrite')).toBe('TodoWrite');
  });
});
