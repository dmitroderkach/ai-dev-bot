/** Audio of the voice replies (OpusEncoder): Gemini TTS answers WAV / PCM, Telegram's voice messages are OGG/Opus. */
export const AUDIO = {
  /** The Opus encoder of the image (Debian's opus-tools, modules/stack/dev-worker/Dockerfile), found on PATH. */
  OPUSENC: 'opusenc',
  /** Speech in mono: 32 kbit/s is clear and keeps a 40 s reply near 160 KB. */
  OPUS_BITRATE_KBPS: 32,
  /** An encode of a reply takes well under a second; a stuck one fails into the Chirp 3 HD fallback. */
  ENCODE_TIMEOUT_MS: 30_000,
  /** The encoded audio is read up to this size (a reply of minutes is far below it). */
  ENCODE_MAX_BUFFER: 16 * 1024 * 1024,
  /** Headerless PCM (audio/L16) without a `rate=` in its MIME type: Gemini TTS's default rate, 16-bit mono. */
  PCM_DEFAULT_RATE: 24_000,
  PCM_BITS: 16,
  PCM_CHANNELS: 1,
  /** opusenc's `--raw-endianness` of little-endian PCM (Gemini's audio/L16). */
  PCM_LITTLE_ENDIAN: 0,
  /** The first bytes of a WAV file (RIFF) and of an Ogg stream (an Ogg page). */
  WAV_MAGIC: 'RIFF',
  OGG_MAGIC: 'OggS',
} as const;
