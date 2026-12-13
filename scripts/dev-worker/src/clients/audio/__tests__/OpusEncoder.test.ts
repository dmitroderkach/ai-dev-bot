import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIO } from '../../../constants/audio';
import { ShellCommandError } from '../../../errors/ShellCommandError';
import { createTestContainer } from '../../../test-utils';
import { OpusEncoder } from '../OpusEncoder';

/** execFile and the stdin of the child it returns. */
const { execFile, stdin } = vi.hoisted(() => ({
  execFile: vi.fn(),
  stdin: { on: vi.fn(), end: vi.fn() },
}));
vi.mock('node:child_process', () => ({ execFile }));

const WAV = Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt ', 'latin1');
const PCM = Buffer.alloc(48);
const OGG = Buffer.from('OggS\u0000encoded', 'latin1');
const PCM_48K = 48_000;
const BAD_INPUT_EXIT = 1;

/** opusenc answers with `stdout` (or fails with `error`). */
function opusenc(stdout: Buffer, error: Error | null = null): void {
  execFile.mockImplementation((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(error, stdout, Buffer.from(String(error ? 'bad input' : ''))));
    return { stdin };
  });
}

/** The arguments opusenc got. */
const argsOf = (): string[] => execFile.mock.calls[0]?.[1] as string[];

describe('OpusEncoder', () => {
  let encoder: OpusEncoder;

  beforeEach(() => {
    execFile.mockReset();
    stdin.end.mockReset();
    const container = createTestContainer();
    container.bind(OpusEncoder).toSelf();
    encoder = container.get(OpusEncoder);
  });

  it('a WAV file: opusenc reads its header from stdin, the Ogg stream from stdout; bounded time and output', async () => {
    opusenc(OGG);

    await expect(encoder.toOggOpus(WAV, 'audio/wav')).resolves.toBe(OGG);

    expect(execFile).toHaveBeenCalledWith(
      AUDIO.OPUSENC,
      ['--quiet', '--bitrate', String(AUDIO.OPUS_BITRATE_KBPS), '-', '-'],
      expect.objectContaining({
        encoding: 'buffer',
        timeout: AUDIO.ENCODE_TIMEOUT_MS,
        maxBuffer: AUDIO.ENCODE_MAX_BUFFER,
      }),
      expect.any(Function)
    );
    expect(stdin.end).toHaveBeenCalledWith(WAV);
  });

  it("headerless PCM: raw 16-bit little-endian mono at the MIME type's rate", async () => {
    opusenc(OGG);

    await encoder.toOggOpus(PCM, `audio/L16;codec=pcm;rate=${PCM_48K}`);

    expect(argsOf()).toEqual(
      expect.arrayContaining(['--raw', '--raw-rate', String(PCM_48K), '--raw-chan', '1'])
    );
    expect(argsOf().join(' ')).toContain('--raw-bits 16');
    expect(argsOf().join(' ')).toContain('--raw-endianness 0');
  });

  it("headerless audio without a rate: Gemini TTS's 24 kHz", async () => {
    opusenc(OGG);

    await encoder.toOggOpus(PCM, 'audio/wav');

    expect(argsOf().join(' ')).toContain(`--raw-rate ${AUDIO.PCM_DEFAULT_RATE}`);
  });

  it('a failed encode throws ShellCommandError with the exit code and stderr', async () => {
    opusenc(Buffer.alloc(0), Object.assign(new Error('Command failed'), { code: BAD_INPUT_EXIT }));

    await expect(encoder.toOggOpus(WAV, 'audio/wav')).rejects.toMatchObject({
      constructor: ShellCommandError,
      exitCode: BAD_INPUT_EXIT,
      stderr: 'bad input',
    });
  });

  it('output that is not an Ogg stream throws', async () => {
    opusenc(Buffer.from('nope'));

    await expect(encoder.toOggOpus(WAV, 'audio/wav')).rejects.toThrow('no Ogg stream (4 bytes)');
  });
});
