import type { ci as en } from '../en/ci';
import type { SectionOf } from '../types';

/** Polish: the Claude Code update reports (utils/workflows/ClaudeUpdateReport, services/ClaudeUpdateMergeRequest). */
export const ci: SectionOf<typeof en> = {
  'ci.unitTests': 'testy jednostkowe workera',
  'ci.sdkContract': 'kontrakt SDK (żywy Claude)',
  'ci.workerEndToEnd': 'worker end to end',
  'ci.fastLane': 'szybka ścieżka (żywy Claude)',
  'ci.oncallCli': 'CLI on-calla',
  'ci.checkRunGreen':
    '🔁 Przebieg kontrolny: wersja się nie zmieniła (Claude Code {cli}, SDK {sdk}), testy zielone, PR niepotrzebny.',
  'ci.checkRunRed':
    '🔴 Przebieg kontrolny na obecnej wersji (Claude Code {cli}, SDK {sdk}): nasze integracje się psują. Możesz przekazać to workerowi: „przeanalizuj przebieg”.',
  'ci.updateBreaks':
    '🔴 Claude Code {cli} (SDK {sdk}) psuje nasze integracje: zostajemy na {fromCli} / {fromSdk}. Możesz przekazać to workerowi: „przeanalizuj przebieg”.',
  'ci.prNotOpened':
    '🆕 Claude Code {cli} (SDK {sdk}): testy zielone, ale nie udało się otworzyć PR ({outcome}).',
  'ci.prReadyProject':
    '🆕 Claude Code {cli} (SDK {sdk}): testy zielone, PR gotowy. Gdy przejdą jego sprawdzenia, przyjdzie prośba o merge (✅ / 🚫), a po merge’u przycisk publikacji obrazu workera.\n{url}',
  'ci.prReadyTemplate':
    '🆕 Claude Code {cli} (SDK {sdk}) w szablonie: testy zielone, PR gotowy. Po merge’u opublikuj wydanie szablonu, wtedy subskrybujące projekty dostaną PR z aktualizacją.\n{url}',
  'ci.checksFailed':
    '🔴 Aktualizacja Claude Code: sprawdzenia PR #{number} nie przeszły ({failed}), prośby o merge nie ma. Możesz przekazać to workerowi: „przeanalizuj PR #{number}”.\n{url}',
  'ci.checksTimedOut':
    '⏳ Aktualizacja Claude Code: sprawdzenia PR #{number} nie skończyły się w {minutes} min ({pending}), prośby o merge nie ma. Możesz przekazać to workerowi: „prośba o merge PR #{number}”.\n{url}',
  'ci.noChecks': 'brak sprawdzeń',
  'ci.mergeRequestFailed':
    '⚠️ Aktualizacja Claude Code: dev-ops nie wysłał prośby o merge PR #{number}: {error}\n{url}',
};
