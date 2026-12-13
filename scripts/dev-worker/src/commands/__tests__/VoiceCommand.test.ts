import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { VOICE_MODEL_ALIASES, VOICE_MODELS } from '../../constants/chat';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/chat/Chat';
import { GeminiSpeechBudget } from '../../services/voice/GeminiSpeechBudget';
import { TTS_SAMPLE_VOICES, VoiceService } from '../../services/VoiceService';
import { VoiceSettings, type VoicePreferences } from '../../services/voice/VoiceSettings';
import { createTestContainer } from '../../test-utils';
import { voiceKeyboard, voiceText } from '../../utils/voice/VoiceKeyboards';
import { VoiceCommand } from '../VoiceCommand';

const MESSAGE_ID = 42;
const AUDIO = Buffer.from('ogg');
const USAGE_LINE = 'Gemini this month: $1.00 of $10.00';
const CURRENT_VOICE = 'Aoede';
const OTHER_VOICE = 'Kore';
const GEMINI_MODEL = 'flash38';
/** A retired model's key (VOICE_MODEL_ALIASES), as a button of an older /voice message names it. */
const RETIRED_MODEL = 'flash31';
const FAILURE = 'TTS down';

/** `/voice` in both lanes: the menu, the settings it changes (only after a working sample), the samples. */
describe('VoiceCommand', () => {
  let command: VoiceCommand;
  let chat: MockProxy<Chat>;
  let voice: MockProxy<VoiceService>;
  let budget: MockProxy<GeminiSpeechBudget>;
  let settings: VoiceSettings;
  let saved: VoicePreferences[];
  let i18n: Translator;

  beforeEach(() => {
    const container = createTestContainer();
    chat = mock<Chat>();
    voice = mock<VoiceService>();
    budget = mock<GeminiSpeechBudget>();
    settings = new VoiceSettings();
    saved = [];
    settings.persist = (patch) => saved.push(patch);
    voice.voiceMode.mockImplementation(() => settings.get().voiceMode ?? 'auto');
    voice.voiceName.mockImplementation(() => settings.get().voiceName ?? CURRENT_VOICE);
    voice.voiceModel.mockImplementation(() => settings.get().voiceModel ?? 'chirp3');
    voice.synthesize.mockResolvedValue(AUDIO);
    budget.speechUsageText.mockResolvedValue(USAGE_LINE);
    container.bind(Chat).toInstance(chat);
    container.bind(VoiceService).toInstance(voice);
    container.bind(GeminiSpeechBudget).toInstance(budget);
    container.bind(VoiceSettings).toInstance(settings);
    container.bind(VoiceCommand).toSelf();
    command = container.get(VoiceCommand);
    i18n = container.get(Translator);
  });

  /** The menu as it should look for the settings now. */
  const menu = () => ({
    html: voiceText(i18n, voice.voiceMode(), voice.voiceName(), voice.voiceModel(), USAGE_LINE),
    keyboard: voiceKeyboard(
      i18n,
      TTS_SAMPLE_VOICES,
      voice.voiceMode(),
      voice.voiceName(),
      voice.voiceModel()
    ),
  });

  describe('/voice', () => {
    it('no argument: the menu with the budget line', async () => {
      await command.voiceCommand('');
      const { html, keyboard } = menu();
      expect(chat.sayHtml).toHaveBeenCalledWith(html, keyboard);
      expect(html).toContain(USAGE_LINE);
    });

    it('a mode: kept and the menu shown', async () => {
      await command.voiceCommand(' ON ');
      expect(saved).toEqual([{ voiceMode: 'on' }]);
      expect(chat.sayHtml).toHaveBeenCalledWith(menu().html, menu().keyboard);
    });

    it('a voice name: its sample first, then kept, then the menu', async () => {
      await command.voiceCommand('kore');
      expect(voice.synthesize).toHaveBeenCalledWith(
        i18n.t('voice.nowVoice', { name: OTHER_VOICE }),
        OTHER_VOICE
      );
      expect(chat.sendVoice).toHaveBeenCalledWith(AUDIO, OTHER_VOICE);
      expect(saved).toEqual([{ voiceName: OTHER_VOICE }]);
      expect(chat.sayHtml).toHaveBeenCalledTimes(1);
    });

    it('a voice that does not work: said, not kept, no menu', async () => {
      voice.synthesize.mockRejectedValue(new Error(FAILURE));
      await command.voiceCommand(OTHER_VOICE);
      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('voice.voiceFailed', { name: OTHER_VOICE, error: FAILURE })
      );
      expect(saved).toEqual([]);
      expect(chat.sayHtml).not.toHaveBeenCalled();
    });

    it('not a name: the usage', async () => {
      await command.voiceCommand('two words');
      expect(chat.say).toHaveBeenCalledWith(i18n.t('voice.commandUsage'));
      expect(voice.synthesize).not.toHaveBeenCalled();
    });

    it('samples: one per sample voice, captioned; the first failure stops them', async () => {
      await command.voiceCommand('samples');
      expect(chat.sendVoice).toHaveBeenCalledTimes(TTS_SAMPLE_VOICES.length);
      expect(chat.sendVoice.mock.calls[0][1]).toBe(
        `${VOICE_MODELS.chirp3.label} · ${TTS_SAMPLE_VOICES[0]} — /voice ${TTS_SAMPLE_VOICES[0]}`
      );

      chat.sendVoice.mockClear();
      voice.synthesize.mockResolvedValueOnce(AUDIO).mockRejectedValueOnce(new Error(FAILURE));
      await command.voiceCommand('samples');
      expect(chat.sendVoice).toHaveBeenCalledTimes(1);
      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('voice.sampleFailed', { name: TTS_SAMPLE_VOICES[1], error: FAILURE })
      );
    });

    it('compare: the current voice with every model; a failing model is said and the rest still play', async () => {
      const models = Object.keys(VOICE_MODELS);
      voice.synthesize.mockImplementation(async (_text, _name, model) => {
        if (model === GEMINI_MODEL) throw new Error(FAILURE);
        return AUDIO;
      });
      await command.voiceCommand('compare');
      expect(voice.synthesize.mock.calls.map((call) => call[2])).toEqual(models);
      expect(chat.sendVoice).toHaveBeenCalledTimes(models.length - 1);
      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('voice.sampleFailed', { name: VOICE_MODELS[GEMINI_MODEL].label, error: FAILURE })
      );
    });
  });

  describe('buttons', () => {
    it('a model: a sample in it first, then kept; the menu edited', async () => {
      await command.onVoiceButton(MESSAGE_ID, 'model', GEMINI_MODEL);
      const { label } = VOICE_MODELS[GEMINI_MODEL];
      expect(voice.synthesize).toHaveBeenCalledWith(
        i18n.t('voice.nowModel', { label }),
        CURRENT_VOICE,
        GEMINI_MODEL
      );
      expect(saved).toEqual([{ voiceModel: GEMINI_MODEL }]);
      expect(chat.editHtml).toHaveBeenCalledWith(MESSAGE_ID, menu().html, menu().keyboard);
    });

    it('a retired model of an older /voice message: its 3.8 replacement, after a sample', async () => {
      const replacement = VOICE_MODEL_ALIASES[RETIRED_MODEL];
      await command.onVoiceButton(MESSAGE_ID, 'model', RETIRED_MODEL);
      expect(voice.synthesize).toHaveBeenCalledWith(
        i18n.t('voice.nowModel', { label: VOICE_MODELS[replacement].label }),
        CURRENT_VOICE,
        replacement
      );
      expect(saved).toEqual([{ voiceModel: replacement }]);
    });

    it('a model that does not work: said and not kept; the menu still edited', async () => {
      voice.synthesize.mockRejectedValue(new Error(FAILURE));
      await command.onVoiceButton(MESSAGE_ID, 'model', GEMINI_MODEL);
      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('voice.modelFailed', { label: VOICE_MODELS[GEMINI_MODEL].label, error: FAILURE })
      );
      expect(saved).toEqual([]);
      expect(chat.editHtml).toHaveBeenCalledTimes(1);
    });

    it('a mode and a sample voice: kept; the ones in force or unknown change nothing', async () => {
      await command.onVoiceButton(MESSAGE_ID, 'mode', 'off');
      await command.onVoiceButton(MESSAGE_ID, 'mode', 'off');
      await command.onVoiceButton(MESSAGE_ID, 'mode', 'loud');
      await command.onVoiceButton(MESSAGE_ID, 'name', OTHER_VOICE);
      await command.onVoiceButton(MESSAGE_ID, 'name', 'Nobody');
      await command.onVoiceButton(MESSAGE_ID, 'model', 'unknown');
      expect(saved).toEqual([{ voiceMode: 'off' }, { voiceName: OTHER_VOICE }]);
      expect(chat.editHtml).toHaveBeenCalledTimes(6);
    });

    it('samples and compare: played, the menu left as it is', async () => {
      await command.onVoiceButton(MESSAGE_ID, 'samples', '');
      await command.onVoiceButton(MESSAGE_ID, 'compare', '');
      expect(chat.sendVoice).toHaveBeenCalledTimes(
        TTS_SAMPLE_VOICES.length + Object.keys(VOICE_MODELS).length
      );
      expect(chat.editHtml).not.toHaveBeenCalled();
    });
  });
});
