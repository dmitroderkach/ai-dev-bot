import { inject, injectable } from '../di/decorators';
import { VOICE_MODELS } from '../constants/chat';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { GeminiSpeechBudget } from '../services/voice/GeminiSpeechBudget';
import { TTS_SAMPLE_VOICES, VOICE_MODES, VoiceService } from '../services/VoiceService';
import { VoiceSettings } from '../services/voice/VoiceSettings';
import { voiceKeyboard, voiceText } from '../utils/voice/VoiceKeyboards';
import { voiceModelKey } from '../utils/voice/VoiceModels';

const ERROR_SHOWN_MAX = 300;

const message = (error: unknown): string => String((error as Error)?.message ?? error);

/**
 * `/voice` in both lanes, answered without a Claude turn: the voice reply settings (mode, voice, speech model) with
 * buttons and the Gemini budget line, samples of the voices and of the speech models. A new voice or model is taken
 * only after a sample of it was spoken.
 */
@injectable()
export class VoiceCommand {
  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(VoiceSettings) private readonly settings: VoiceSettings,
    @inject(GeminiSpeechBudget) private readonly budget: GeminiSpeechBudget,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** The `/voice` message: settings and buttons (`messageId`: edit that message instead of sending one). */
  public async voiceMenu(messageId?: number): Promise<void> {
    const keyboard = voiceKeyboard(
      this.i18n,
      TTS_SAMPLE_VOICES,
      this.voice.voiceMode(),
      this.voice.voiceName(),
      this.voice.voiceModel()
    );
    const html = voiceText(
      this.i18n,
      this.voice.voiceMode(),
      this.voice.voiceName(),
      this.voice.voiceModel(),
      await this.budget.speechUsageText()
    );
    if (messageId) await this.chat.editHtml(messageId, html, keyboard);
    else await this.chat.sayHtml(html, keyboard);
  }

  private async voiceSamples(): Promise<void> {
    for (const name of TTS_SAMPLE_VOICES) {
      try {
        await this.chat.sendVoice(
          await this.voice.synthesize(this.i18n.t('voice.sampleText'), name),
          `${VOICE_MODELS[this.voice.voiceModel()].label} · ${name} — /voice ${name}`
        );
      } catch (error) {
        await this.chat.say(
          this.i18n.t('voice.sampleFailed', {
            name,
            error: message(error).slice(0, ERROR_SHOWN_MAX),
          })
        );
        return;
      }
    }
  }

  /** The same sentence in the current voice with every speech model, to compare them by ear. */
  private async voiceCompare(): Promise<void> {
    for (const [key, { label }] of Object.entries(VOICE_MODELS)) {
      try {
        await this.chat.sendVoice(
          await this.voice.synthesize(this.i18n.t('voice.sampleText'), this.voice.voiceName(), key),
          `${label} · ${this.voice.voiceName()}`
        );
      } catch (error) {
        await this.chat.say(
          this.i18n.t('voice.sampleFailed', {
            name: label,
            error: message(error).slice(0, ERROR_SHOWN_MAX),
          })
        );
      }
    }
  }

  /** Switch to the speech model `key` after a sample of it; false when it does not work. */
  private async setVoiceModel(key: string): Promise<boolean> {
    const { label } = VOICE_MODELS[key];
    try {
      await this.chat.sendVoice(
        await this.voice.synthesize(
          this.i18n.t('voice.nowModel', { label }),
          this.voice.voiceName(),
          key
        ),
        label
      );
    } catch (error) {
      await this.chat.say(
        this.i18n.t('voice.modelFailed', { label, error: message(error).slice(0, ERROR_SHOWN_MAX) })
      );
      return false;
    }
    this.settings.set({ voiceModel: key });
    return true;
  }

  /** Switch to the voice `name` after a sample of it; false when it does not work. */
  private async setVoice(name: string): Promise<boolean> {
    try {
      await this.chat.sendVoice(
        await this.voice.synthesize(this.i18n.t('voice.nowVoice', { name }), name),
        name
      );
    } catch (error) {
      await this.chat.say(
        this.i18n.t('voice.voiceFailed', { name, error: message(error).slice(0, ERROR_SHOWN_MAX) })
      );
      return false;
    }
    this.settings.set({ voiceName: name });
    return true;
  }

  /** `/voice` [auto | on | off | samples | compare | <voice name>]: voice reply settings, answered without a turn. */
  public async voiceCommand(argument?: string): Promise<void> {
    const arg = (argument ?? '').trim();
    if (!arg) return this.voiceMenu();
    if (VOICE_MODES.includes(arg.toLowerCase())) {
      this.settings.set({ voiceMode: arg.toLowerCase() });
      return this.voiceMenu();
    }
    if (arg.toLowerCase() === 'samples') return this.voiceSamples();
    if (arg.toLowerCase() === 'compare') return this.voiceCompare();
    const name = arg.charAt(0).toUpperCase() + arg.slice(1).toLowerCase();
    if (!/^[A-Z][a-z]+$/.test(name)) {
      await this.chat.say(this.i18n.t('voice.commandUsage'));
      return;
    }
    if (await this.setVoice(name)) await this.voiceMenu();
  }

  /** A `/voice` button: `mode:<auto|on|off>`, `name:<voice>`, `model:<key>`, `samples`, `compare`; menu updated. */
  public async onVoiceButton(messageId: number, id: string, value: string): Promise<void> {
    if (id === 'samples') return this.voiceSamples();
    if (id === 'compare') return this.voiceCompare();
    // A button of an older /voice message may name a retired model: its 3.8 replacement
    const model = id === 'model' ? voiceModelKey(value) : null;
    if (model && model !== this.voice.voiceModel()) await this.setVoiceModel(model);
    if (id === 'mode' && VOICE_MODES.includes(value) && value !== this.voice.voiceMode())
      this.settings.set({ voiceMode: value });
    if (id === 'name' && TTS_SAMPLE_VOICES.includes(value) && value !== this.voice.voiceName())
      await this.setVoice(value);
    await this.voiceMenu(messageId);
  }
}
