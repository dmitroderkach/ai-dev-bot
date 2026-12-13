import { execFile } from 'node:child_process';
import { injectable } from '../../di/decorators';
import { AUDIO } from '../../constants/audio';
import { ShellCommandError } from '../../errors/ShellCommandError';

/** `rate=<Hz>` of a PCM MIME type (audio/L16;codec=pcm;rate=24000). */
const RATE_PARAMETER = /(?:^|;)\s*rate=(\d+)/i;

/** Whether `audio` starts with `magic` (a file format's first bytes). */
const startsWith = (audio: Buffer, magic: string): boolean =>
  audio.subarray(0, magic.length).toString('latin1') === magic;

/**
 * OGG/Opus of a speech audio for Telegram's voice messages (sendVoice takes OGG/Opus, not WAV): the image's `opusenc`
 * (one command with arguments, never a shell; the audio through stdin, the Ogg stream from stdout), bounded in time and
 * output. A WAV file is read with its header; headerless 16-bit PCM (audio/L16, or bytes without a RIFF header) as raw
 * little-endian mono at the MIME type's rate (Gemini TTS's 24 kHz by default). A failure throws ShellCommandError (exit
 * code, stderr), and so does output that is not an Ogg stream.
 */
@injectable()
export class OpusEncoder {
  public async toOggOpus(audio: Buffer, mimeType: string): Promise<Buffer> {
    const args = [
      '--quiet',
      '--bitrate',
      String(AUDIO.OPUS_BITRATE_KBPS),
      ...inputFormat(audio, mimeType),
      '-',
      '-',
    ];
    const shown = [AUDIO.OPUSENC, ...args];
    const ogg = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        AUDIO.OPUSENC,
        args,
        {
          encoding: 'buffer',
          timeout: AUDIO.ENCODE_TIMEOUT_MS,
          maxBuffer: AUDIO.ENCODE_MAX_BUFFER,
        },
        (error, stdout, stderr) => {
          // execFile's callback gets stderr beside the error (only its promise form puts it on the error)
          if (error) reject(ShellCommandError.from(shown, Object.assign(error, { stderr })));
          else resolve(stdout);
        }
      );
      // A child that exits before it read all of stdin: its exit code says why (the callback above)
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(audio);
    });
    if (!startsWith(ogg, AUDIO.OGG_MAGIC)) {
      const command = shown.join(' ');
      throw new ShellCommandError(
        `${command}: no Ogg stream (${ogg.length} bytes)`,
        command,
        0,
        ''
      );
    }
    return ogg;
  }
}

/** opusenc's input options: none for a WAV file (its header gives the format), raw PCM's otherwise. */
function inputFormat(audio: Buffer, mimeType: string): string[] {
  if (startsWith(audio, AUDIO.WAV_MAGIC)) return [];
  const rate = Number(RATE_PARAMETER.exec(mimeType)?.[1] ?? AUDIO.PCM_DEFAULT_RATE);
  return [
    '--raw',
    '--raw-bits',
    String(AUDIO.PCM_BITS),
    '--raw-rate',
    String(rate),
    '--raw-chan',
    String(AUDIO.PCM_CHANNELS),
    '--raw-endianness',
    String(AUDIO.PCM_LITTLE_ENDIAN),
  ];
}
