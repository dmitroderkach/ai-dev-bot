/**
 * The project the worker / fast lane serve (docs/SETUP.md), from the environment the stack module gives them, so no
 * project name is written into the code:
 *
 *   repo          GITHUB_REPO ("owner/name")
 *   repoName      its name ("name"): the working copy's directory, the Claude Code project of the memory
 *   namePrefix    NAME_PREFIX, else the prefix of the dev-ops / dev-bot function name ("<project>-<env>-dev-ops"), else
 *                 the repository name: log groups, Transcribe jobs, User-Agent strings
 *   projectName   PROJECT_NAME, else namePrefix without a usual environment suffix: secret names ("<project>-oncall")
 *   oncallWorkflow ONCALL_WORKFLOW (module input oncall_workflow; empty when the project has no daily on-call), else
 *                 DEFAULT_ONCALL_WORKFLOW: the workflow whose runs carry the on-call reports
 */
import { LANGUAGE_PROFILES, type Language } from '../constants/i18n';

const ENVIRONMENT_SUFFIX = /-(prod|production|dev|development|stage|staging|test)$/;
/** The module's default on-call workflow (modules/stack, input oncall_workflow). */
export const DEFAULT_ONCALL_WORKFLOW = 'oncall.yml';

/** The project's names. */
export interface ProjectConfig {
  repo: string;
  repoName: string;
  namePrefix: string;
  projectName: string;
  /** Empty: the project has no daily on-call, so there are no reports to look for. */
  oncallWorkflow: string;
}

export function projectConfig(
  env: Record<string, string | undefined> = process.env
): ProjectConfig {
  const repo = env.GITHUB_REPO ?? '';
  const repoName = repo.split('/')[1] || 'project';
  const fromFunction = String(env.DEV_OPS_FUNCTION ?? env.DEV_BOT_FUNCTION ?? '').replace(
    /-(dev-ops|dev-bot)$/,
    ''
  );
  const namePrefix = env.NAME_PREFIX || fromFunction || repoName;
  const projectName = env.PROJECT_NAME || namePrefix.replace(ENVIRONMENT_SUFFIX, '');
  const oncallWorkflow = (env.ONCALL_WORKFLOW ?? DEFAULT_ONCALL_WORKFLOW).trim();
  return { repo, repoName, namePrefix, projectName, oncallWorkflow };
}

/** A system prompt with the chat language filled in ({{OWNER_LANGUAGE}}: its English name, e.g. "Ukrainian"). */
export function withChatLanguage(prompt: string, language: Language): string {
  return prompt.replaceAll('{{OWNER_LANGUAGE}}', LANGUAGE_PROFILES[language].englishName);
}

/**
 * A prompt with the project's names filled in: {{REPO}} (owner/name), {{REPO_NAME}}, {{PROJECT}} (projectName),
 * {{NAME_PREFIX}}. Unknown placeholders stay as they are ({{OWNER_LANGUAGE}}: withChatLanguage, at session start).
 */
export function renderPrompt(text: string, config: ProjectConfig = projectConfig()): string {
  const values: Record<string, string> = {
    REPO: config.repo,
    REPO_NAME: config.repoName,
    PROJECT: config.projectName,
    NAME_PREFIX: config.namePrefix,
  };
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => values[key] ?? match);
}
