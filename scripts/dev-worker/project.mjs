/**
 * The project the worker / fast lane serve (docs/SETUP.md), from the environment the stack module gives them, so no
 * project name is written into the code:
 *
 *   repo          GITHUB_REPO ("owner/name")
 *   repoName      its name ("name"): the working copy's directory, the Claude Code project of the memory
 *   namePrefix    NAME_PREFIX, else the prefix of the dev-ops / dev-bot function name ("<project>-<env>-dev-ops"), else
 *                 the repository name: log groups, Transcribe jobs, User-Agent strings
 *   projectName   PROJECT_NAME, else namePrefix without a usual environment suffix: secret names ("<project>-oncall")
 */
const ENVIRONMENT_SUFFIX = /-(prod|production|dev|development|stage|staging|test)$/;

export function projectConfig(env = process.env) {
  const repo = env.GITHUB_REPO ?? '';
  const repoName = repo.split('/')[1] || 'project';
  const fromFunction = String(env.DEV_OPS_FUNCTION ?? env.DEV_BOT_FUNCTION ?? '').replace(
    /-(dev-ops|dev-bot)$/,
    ''
  );
  const namePrefix = env.NAME_PREFIX || fromFunction || repoName;
  const projectName = env.PROJECT_NAME || namePrefix.replace(ENVIRONMENT_SUFFIX, '');
  return { repo, repoName, namePrefix, projectName };
}

/**
 * A prompt with the project's names filled in: {{REPO}} (owner/name), {{REPO_NAME}}, {{PROJECT}} (projectName),
 * {{NAME_PREFIX}}. Unknown placeholders stay as they are.
 */
export function renderPrompt(text, config = projectConfig()) {
  const values = {
    REPO: config.repo,
    REPO_NAME: config.repoName,
    PROJECT: config.projectName,
    NAME_PREFIX: config.namePrefix,
  };
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => values[key] ?? match);
}
