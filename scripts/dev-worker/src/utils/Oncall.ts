import { ONCALL } from '../constants/oncall';

/** A job of an on-call run, as far as the "sent to the chat" check reads it. */
export interface OncallJob {
  steps?: { name?: string; conclusion?: string | null }[];
}

/**
 * The GitHub API path of the completed runs of the on-call `workflow` (the project's oncall_workflow) younger than
 * ONCALL.MAX_AGE_MS (newest first).
 */
export function oncallRunsPath(repo: string, workflow: string, now: number = Date.now()): string {
  const since = new Date(now - ONCALL.MAX_AGE_MS).toISOString();
  return `repos/${repo}/actions/workflows/${workflow}/runs?status=completed&per_page=${ONCALL.RUNS_PER_PAGE}&created=${encodeURIComponent(`>=${since}`)}`;
}

/** The GitHub API path of a run's jobs. */
export function oncallJobsPath(repo: string, runId: number): string {
  return `repos/${repo}/actions/runs/${runId}/jobs?per_page=${ONCALL.JOBS_PER_PAGE}`;
}

/** The on-call job of a run sent its report (or its failure notice) to the chat. */
export function oncallReportSent(jobs: OncallJob[] | undefined): boolean {
  return (jobs ?? []).some((job) =>
    (job.steps ?? []).some(
      (step) =>
        (ONCALL.CHAT_STEPS as readonly string[]).includes(String(step.name)) &&
        step.conclusion === 'success'
    )
  );
}
