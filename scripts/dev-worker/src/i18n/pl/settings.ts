import type { settings as en } from '../en/settings';
import type { SectionOf } from '../types';

/**
 * Polish: /model, /effort, /autocompact, /mode, /compact (utils/Settings, commands/SettingsCommands, constants/chat,
 * lanes/worker/settings/WorkerSettings, commands/CompactCommand, utils/claude/CompactText).
 */
export const settings: SectionOf<typeof en> = {
  'settings.modeAboutBypass': 'bez sprawdzeń, wszystko dozwolone',
  'settings.modeAboutAuto': 'klasyfikator: bezpieczne sam, ryzykowne pyta',
  'settings.modeAboutManual': 'każda akcja ze zmianami do potwierdzenia',
  'settings.modeAboutPlan': 'tylko czytam i analizuję, na końcu plan',
  'settings.voiceModeAuto': 'na twoje głosówki',
  'settings.voiceModeOn': 'na każdą odpowiedź',
  'settings.voiceModeOff': 'nigdy',
  'settings.voiceModelChirp3': 'szybko, za każdym razem ten sam głos (Cloud Text-to-Speech)',
  'settings.voiceModelFlash38': 'najbardziej naturalna intonacja i akcent, wolniej',
  'settings.voiceModelLite38': 'naturalnie i szybciej, na codzienne odpowiedzi',
  'settings.laneFastLane': 'Lambda (szybka ścieżka)',
  'settings.laneWorker': 'Worker',
  // The words that name a lane before a value (/model worker …), separated by spaces; every language's are understood
  'settings.laneWordsFastLane': 'lambda lambdy lambdę szybka',
  'settings.laneWordsWorker': 'worker workera',
  'settings.modelAboutHaiku': 'najszybszy, do krótkich odpowiedzi',
  'settings.modelAboutSonnet': 'szybki i mądry (domyślny dla Lambdy)',
  'settings.modelAboutOpus': 'najmocniejszy (domyślny dla workera)',
  'settings.modelAboutFable': 'najnowszy model',
  'settings.autoCompactAuto': 'auto',
  'settings.unitThousand': 'k',
  'settings.unitMillion': 'm',
  'settings.autoCompactAutoInForce': 'auto ({inForce})',
  'settings.autoCompactPending': '{inForce} (od następnej sesji: {set})',
  'settings.autoCompactSmaller': '{set} (obowiązuje {inForce})',
  'settings.autoCompactAutoDefault': 'auto (domyślne Claude Code)',
  'settings.modelDefault': 'domyślny dla modelu',
  'settings.nameModel': 'model',
  'settings.nameEffort': 'effort',
  'settings.nameMode': 'tryb',
  'settings.nameTimeZone': 'strefa czasowa',
  'settings.nameLanguage': 'język',
  'settings.nameVoiceMode': 'odpowiedzi głosowe',
  'settings.nameVoiceName': 'głos',
  'settings.nameVoiceModel': 'model głosu',
  'settings.nameAutoCompact': 'autokompakt',
  'settings.nextSessionFastLane': 'od następnej sesji Lambdy',
  'settings.nextSessionWorker': 'od następnego startu workera',
  'settings.modeHeader': '⚡ Lambda: zawsze tylko czyta (nie ma trybów).\n🛠 Tryb workera:\n\n',
  'settings.modelHeader': '{emoji} Model ({lane})',
  'settings.modelPreviousHint':
    '<i>Wybierz wersję: zostanie, dopóki nie wybierzesz innej, także po aktualizacji. Aliasy (Wstecz) zawsze biorą najnowszą wersję.</i>',
  'settings.effortView':
    '{emoji} Effort ({lane}): <b>{effort}</b> · model {model}\n<i>Albo tekstem: /effort [worker | lambda] low | medium | high | xhigh | max | default</i>',
  'settings.autoCompactHeader': '{emoji} Autokompakt ({lane}): <b>{state}</b>',
  'settings.autoCompactInForce': 'Obowiązuje teraz: okno {window}',
  'settings.autoCompactThreshold': ', kompresja od ~{threshold}',
  'settings.autoCompactNewValue': '<i>Nowa wartość zadziała {when}</i>',
  'settings.autoCompactHint':
    '<i>Albo tekstem: /autocompact [worker | lambda] auto | 400k | 600k | 1m (od 100k do 1m)</i>',
  'settings.autoCompactButtonAuto': 'Auto',
  'settings.appliesWhen': 'zadziała {when}',
  'settings.notSaved': '⚠️ Nie zapisano ustawienia: {error}',
  'settings.modelUsage':
    'ℹ️ /model [worker | lambda] <nazwa>, np. /model haiku albo /model worker claude-opus-5-5',
  'settings.modelUnknown':
    '⚠️ Nie udało się wybrać modelu {model}: Claude go nie zna albo nie ma go w twoim planie.\n{emoji} {lane}: zostaje model {current}',
  'settings.modelNotChecked': 'modelu nie sprawdzono: Claude nie odpowiedział na sprawdzenie',
  'settings.effortUsage':
    'ℹ️ /effort [worker | lambda] low | medium | high | xhigh | max | default',
  'settings.autoCompactUsage':
    'ℹ️ /autocompact [worker | lambda] auto | 400k | 600k | 1m (okno od 100k do 1m tokenów)',
  'settings.modeRefused': '⚠️ Tryb {mode} jest niedostępny: {reason}',
  'settings.modeSwitchedByClaude':
    '{emoji} Claude przeszedł w tryb {mode} (wcześniej: {previous}) · /mode',
  'settings.modeSet': '{emoji} Tryb: {mode}',
  'settings.modeUnknown': 'ℹ️ Claude Code przeszedł w tryb {mode}, którego nie ma w /mode',
  'settings.modelRefused': '⚠️ Nie udało się wybrać modelu {model}: {reason}',
  'settings.effortRefused': '⚠️ Nie udało się ustawić effort {level}: {reason}',
  'settings.compactGone': 'ℹ️ To pytanie jest już nieaktualne: wyślij /compact jeszcze raz',
  'settings.compactWhose': '🗜 Czyj kontekst skompresować?',
  'settings.compactKeep': '<i>Co zachować: {instructions}</i>',
  'settings.compactFailed': '⚠️ {prefix}/compact się nie udał: {reason}',
  'settings.compactDone': '🗜 {prefix}Kontekst skompresowany: {before} → {after}',
  'settings.compactPrefixFastLane': 'Lambda: ',
};
