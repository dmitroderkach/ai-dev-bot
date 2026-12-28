import { describe, expect, it } from 'vitest';
import { briefOf, contentParts, elapsedText, errorText } from '../WorkerText';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const START = 1_700_000_000_000;
const ERROR_MAX = 5;
const COMMAND = 'npm test';

const after = (seconds: number): number => START + seconds * MS_PER_SECOND;

describe('WorkerText', () => {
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
    it('the texts (trimmed, blank ones left out), the tool calls and the tool results of a message', () => {
      const content = [
        { type: 'text', text: '  Hello  ' },
        { type: 'text', text: '   ' },
        { type: 'tool_use', name: 'Bash', input: { command: COMMAND } },
        { type: 'tool_result', tool_use_id: 'a', content: 'ok' },
        { type: 'thinking', text: 'hidden' },
      ];

      expect(contentParts(content)).toEqual({
        texts: ['Hello'],
        calls: [content[2]],
        results: [content[3]],
      });
    });

    it('nothing from content that is not a list', () => {
      expect(contentParts('plain')).toEqual({ texts: [], calls: [], results: [] });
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
