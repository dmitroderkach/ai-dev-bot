import type { settings as en } from '../en/settings';
import type { SectionOf } from '../types';

/**
 * Ukrainian: /model, /effort, /autocompact, /mode, /compact (utils/Settings, commands/SettingsCommands, constants/chat,
 * lanes/worker/settings/WorkerSettings, commands/CompactCommand, utils/claude/CompactText).
 */
export const settings: SectionOf<typeof en> = {
  'settings.modeAboutBypass': 'без перевірок, дозволено все',
  'settings.modeAboutAuto': 'класифікатор: безпечне сам, ризиковане питає',
  'settings.modeAboutManual': 'кожна дія зі змінами на підтвердження',
  'settings.modeAboutPlan': 'тільки читаю й аналізую, в кінці план',
  'settings.voiceModeAuto': 'на твої голосові',
  'settings.voiceModeOn': 'на кожну відповідь',
  'settings.voiceModeOff': 'ніколи',
  'settings.voiceModelChirp3': 'швидко, щоразу той самий голос (Cloud Text-to-Speech)',
  'settings.voiceModelFlash38': 'найприродніші інтонація й наголоси, повільніше',
  'settings.voiceModelLite38': 'природно й швидше, для щоденних відповідей',
  'settings.laneFastLane': 'Лямбда (швидка смуга)',
  'settings.laneWorker': 'Робочий воркер',
  // The words that name a lane before a value (/model воркер …), separated by spaces; every language's are understood
  'settings.laneWordsFastLane': 'лямбда лямбди лямбду',
  'settings.laneWordsWorker': 'воркер воркера',
  'settings.modelAboutHaiku': 'найшвидша, для коротких відповідей',
  'settings.modelAboutSonnet': 'швидка й розумна (дефолт Лямбди)',
  'settings.modelAboutOpus': 'найсильніша (дефолт воркера)',
  'settings.modelAboutFable': 'найновіша модель',
  'settings.autoCompactAuto': 'авто',
  'settings.unitThousand': 'к',
  'settings.unitMillion': 'м',
  'settings.autoCompactAutoInForce': 'авто ({inForce})',
  'settings.autoCompactPending': '{inForce} (з наступної сесії: {set})',
  'settings.autoCompactSmaller': '{set} (діє {inForce})',
  'settings.autoCompactAutoDefault': 'авто (за замовчуванням Claude Code)',
  'settings.modelDefault': 'за замовчуванням моделі',
  'settings.nameModel': 'модель',
  'settings.nameEffort': 'effort',
  'settings.nameMode': 'режим',
  'settings.nameTimeZone': 'таймзона',
  'settings.nameLanguage': 'мова',
  'settings.nameVoiceMode': 'голосові відповіді',
  'settings.nameVoiceName': 'голос',
  'settings.nameVoiceModel': 'модель голосу',
  'settings.nameAutoCompact': 'автокомпакт',
  'settings.nextSessionFastLane': 'з наступної сесії Лямбди',
  'settings.nextSessionWorker': 'з наступного старту робочого воркера',
  'settings.modeHeader':
    '⚡ Лямбда: завжди лише читає (режимів не має).\n🛠 Режим робочого воркера:\n\n',
  'settings.modelHeader': '{emoji} Модель ({lane})',
  'settings.modelPreviousHint':
    '<i>Вибери версію: вона лишиться, доки не вибереш іншу, навіть після оновлення. Аліаси (Назад) завжди беруть найновішу версію.</i>',
  'settings.effortView':
    '{emoji} Effort ({lane}): <b>{effort}</b> · модель {model}\n<i>Або текстом: /effort [воркер | лямбда] low | medium | high | xhigh | max | default</i>',
  'settings.autoCompactHeader': '{emoji} Автокомпакт ({lane}): <b>{state}</b>',
  'settings.autoCompactInForce': 'Діє зараз: вікно {window}',
  'settings.autoCompactThreshold': ', стиснення з ~{threshold}',
  'settings.autoCompactNewValue': '<i>Нове значення застосується {when}</i>',
  'settings.autoCompactHint':
    '<i>Або текстом: /autocompact [воркер | лямбда] auto | 400k | 600k | 1m (від 100k до 1m)</i>',
  'settings.autoCompactButtonAuto': 'Авто',
  'settings.appliesWhen': 'застосується {when}',
  'settings.notSaved': '⚠️ Налаштування не збереглося: {error}',
  'settings.modelUsage':
    'ℹ️ /model [воркер | лямбда] <назва>, наприклад /model haiku або /model воркер claude-opus-5-5',
  'settings.modelUnknown':
    '⚠️ Модель {model} не вдалося вибрати: Claude її не знає або її немає у твоєму плані.\n{emoji} {lane}: лишається модель {current}',
  'settings.modelNotChecked': 'модель не перевірено: Claude не відповів на перевірку',
  'settings.effortUsage':
    'ℹ️ /effort [воркер | лямбда] low | medium | high | xhigh | max | default',
  'settings.autoCompactUsage':
    'ℹ️ /autocompact [воркер | лямбда] auto | 400k | 600k | 1m (вікно від 100k до 1m токенів)',
  'settings.modeRefused': '⚠️ Режим {mode} недоступний: {reason}',
  'settings.modeSwitchedByClaude':
    '{emoji} Claude перейшов у режим {mode} (було: {previous}) · /mode',
  'settings.modeSet': '{emoji} Режим: {mode}',
  'settings.modeUnknown': 'ℹ️ Claude Code перейшов у режим {mode}, якого немає в /mode',
  'settings.modelRefused': '⚠️ Модель {model} не вдалося вибрати: {reason}',
  'settings.effortRefused': '⚠️ Effort {level} не вдалося встановити: {reason}',
  'settings.compactGone': 'ℹ️ Це питання вже неактуальне: надішли /compact ще раз',
  'settings.compactWhose': '🗜 Чий контекст стиснути?',
  'settings.compactKeep': '<i>Що зберегти: {instructions}</i>',
  'settings.compactFailed': '⚠️ {prefix}/compact не вдався: {reason}',
  'settings.compactDone': '🗜 {prefix}Контекст стиснуто: {before} → {after}',
  'settings.compactPrefixFastLane': 'Лямбда: ',
};
