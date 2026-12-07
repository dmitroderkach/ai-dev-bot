import type { ci as en } from '../en/ci';
import type { SectionOf } from '../types';

/** Ukrainian: the Claude Code update reports (utils/workflows/ClaudeUpdateReport, services/ClaudeUpdateMergeRequest). */
export const ci: SectionOf<typeof en> = {
  'ci.unitTests': 'юніт-тести воркера',
  'ci.sdkContract': 'контракт SDK (живий Claude)',
  'ci.workerEndToEnd': 'воркер end to end',
  'ci.fastLane': 'швидка смуга (живий Claude)',
  'ci.oncallCli': 'CLI онколу',
  'ci.checkRunGreen':
    '🔁 Перевірочний прогін: версія не змінилась (Claude Code {cli}, SDK {sdk}), тести зелені, PR не потрібен.',
  'ci.checkRunRed':
    '🔴 Перевірочний прогін на поточній версії (Claude Code {cli}, SDK {sdk}): наші інтеграції ламаються. Можна віддати воркеру: «розбери прогін».',
  'ci.updateBreaks':
    '🔴 Claude Code {cli} (SDK {sdk}) ламає наші інтеграції: лишаємось на {fromCli} / {fromSdk}. Можна віддати воркеру: «розбери прогін».',
  'ci.prNotOpened':
    '🆕 Claude Code {cli} (SDK {sdk}): тести зелені, але PR не вдалося відкрити ({outcome}).',
  'ci.prReadyProject':
    '🆕 Claude Code {cli} (SDK {sdk}): тести зелені, PR готовий. Коли пройдуть його перевірки, прийде запит на мердж (✅ / 🚫), після мерджу — кнопка публікації образу воркера.\n{url}',
  'ci.prReadyTemplate':
    '🆕 Claude Code {cli} (SDK {sdk}) у шаблоні: тести зелені, PR готовий. Після мерджу опублікуй реліз шаблону, тоді підписані проєкти отримають PR оновлення.\n{url}',
  'ci.checksFailed':
    '🔴 Оновлення Claude Code: перевірки PR #{number} впали ({failed}), запиту на мердж нема. Можна віддати воркеру: «розбери PR #{number}».\n{url}',
  'ci.checksTimedOut':
    '⏳ Оновлення Claude Code: перевірки PR #{number} не закінчились за {minutes} хв ({pending}), запиту на мердж нема. Можна віддати воркеру: «запит на мердж PR #{number}».\n{url}',
  'ci.noChecks': 'перевірок нема',
  'ci.mergeRequestFailed':
    '⚠️ Оновлення Claude Code: dev-ops не надіслав запит на мердж PR #{number}: {error}\n{url}',
};
