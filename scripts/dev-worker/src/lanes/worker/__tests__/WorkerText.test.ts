import { describe, expect, it } from 'vitest';
import { briefOf, contentParts, describeTool, elapsedText, errorText } from '../WorkerText';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const START = 1_700_000_000_000;
const TOOL_DETAIL_MAX = 120;
const ERROR_MAX = 5;
const COMMAND = 'npm test';
const FILE = '/repo/src/index.ts';

const after = (seconds: number): number => START + seconds * MS_PER_SECOND;

describe('WorkerText', () => {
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
      expect(describeTool('Bash', { command: long })).toBe(
        `Bash: ${long.slice(0, TOOL_DETAIL_MAX)}`
      );
      expect(describeTool('TodoWrite', { todos: [] })).toBe('TodoWrite');
      expect(describeTool('TodoWrite')).toBe('TodoWrite');
    });
  });

  describe('elapsedText', () => {
    it('seconds, minutes with seconds, hours with minutes', () => {
      const seconds = 40;
      const minutes = 3;
      const hours = 1;
      expect(elapsedText(START, after(seconds))).toBe('40s');
      expect(elapsedText(START, after(minutes * SECONDS_PER_MINUTE + 2))).toBe('3m02s');
      expect(elapsedText(START, after(hours * SECONDS_PER_HOUR + 5 * SECONDS_PER_MINUTE))).toBe(
        '1h05m'
      );
    });

    it('never negative', () => {
      expect(elapsedText(after(SECONDS_PER_MINUTE), START)).toBe('0s');
    });

    it('until now by default', () => {
      expect(elapsedText(Date.now())).toBe('0s');
    });
  });

  describe('contentParts', () => {
    it('the texts (trimmed, blank ones left out) and the tool calls of a message', () => {
      const content = [
        { type: 'text', text: '  Hello  ' },
        { type: 'text', text: '   ' },
        { type: 'tool_use', name: 'Bash', input: { command: COMMAND } },
        { type: 'tool_use' },
        { type: 'thinking', text: 'hidden' },
      ];

      expect(contentParts(content)).toEqual({ texts: ['Hello'], steps: [`Bash: ${COMMAND}`, ''] });
    });

    it('nothing from content that is not a list', () => {
      expect(contentParts('plain')).toEqual({ texts: [], steps: [] });
    });
  });

  describe('briefOf', () => {
    it('a string brief, trimmed', () => {
      expect(briefOf('  Do it  ')).toBe('Do it');
    });

    it('the text blocks joined by a blank line', () => {
      const content = [
        { type: 'text', text: ' First ' },
        { type: 'image' },
        { type: 'text', text: '' },
        { type: 'text', text: 'Second' },
      ];
      expect(briefOf(content)).toBe('First\n\nSecond');
    });

    it('empty for anything else', () => {
      expect(briefOf(null)).toBe('');
    });
  });

  describe('errorText', () => {
    it("an error's message, clipped", () => {
      expect(errorText(new Error('broken pipe'), ERROR_MAX)).toBe('broke');
    });

    it('a thrown value that is not an error, as text', () => {
      expect(errorText('plain failure', ERROR_MAX)).toBe('plain');
      expect(errorText(null, ERROR_MAX)).toBe('null');
    });
  });
});
