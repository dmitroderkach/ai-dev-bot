/** The outcomes and versions of a Claude Code update run (the workflow's environment). */
export type ClaudeUpdateRun = Record<string, string | undefined>;

const mark = (outcome: string | undefined): string =>
  outcome === 'success' ? '✅' : outcome === 'skipped' ? '⏭' : '🔴';

/** The owner's report of a Claude Code update run (green with the PR, a check run, or what failed). */
export function claudeUpdateReportText(e: ClaudeUpdateRun): string {
  const checks = [
    `${mark(e.UNIT)} юніт-тести воркера`,
    `${mark(e.SMOKE)} контракт SDK (живий Claude)`,
    `${mark(e.WORKER)} воркер end to end`,
    `${mark(e.FAST_LANE)} швидка смуга (живий Claude)`,
    `${mark(e.CLI_SMOKE)} CLI онколу`,
  ];
  const green = [e.UNIT, e.SMOKE, e.WORKER, e.FAST_LANE, e.CLI_SMOKE].every((o) => o === 'success');
  // A forced run on the versions already pinned: a check of the integrations, no PR to open
  const unchanged = e.CLI === e.FROM_CLI && e.SDK === e.FROM_SDK;
  let head: string;
  if (unchanged) {
    head = green
      ? `🔁 Перевірочний прогін: версія не змінилась (Claude Code ${e.CLI}, SDK ${e.SDK}), тести зелені, PR не потрібен.`
      : `🔴 Перевірочний прогін на поточній версії (Claude Code ${e.CLI}, SDK ${e.SDK}): наші інтеграції ламаються. Можна віддати воркеру: «розбери прогін».`;
  } else if (!green) {
    head = `🔴 Claude Code ${e.CLI} (SDK ${e.SDK}) ламає наші інтеграції: лишаємось на ${e.FROM_CLI} / ${e.FROM_SDK}. Можна віддати воркеру: «розбери прогін».`;
  } else if (!e.PR_URL) {
    head = `🆕 Claude Code ${e.CLI} (SDK ${e.SDK}): тести зелені, але PR не вдалося відкрити (${e.PR_OUTCOME}).`;
  } else if (e.NAME_PREFIX) {
    head = `🆕 Claude Code ${e.CLI} (SDK ${e.SDK}): тести зелені, PR готовий. Коли пройдуть його перевірки, прийде запит на мердж (✅ / 🚫), після мерджу — кнопка публікації образу воркера.\n${e.PR_URL}`;
  } else {
    head = `🆕 Claude Code ${e.CLI} (SDK ${e.SDK}) у шаблоні: тести зелені, PR готовий. Після мерджу опублікуй реліз шаблону, тоді підписані проєкти отримають PR оновлення.\n${e.PR_URL}`;
  }
  return `${head}\n\n${checks.join('\n')}\n${e.RUN_URL}`;
}
