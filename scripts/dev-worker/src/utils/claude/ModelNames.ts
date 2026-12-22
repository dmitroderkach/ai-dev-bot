/** A Claude model id: `claude-<family>-<major>[-<minor>][-<date>]`, maybe with a variant (`[1m]`). */
const MODEL_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[[^\]]*\])?$/;

/** The model a session runs on, as Claude Code resolved the one set (an alias or a full id). */
export interface RunningModel {
  /** The setting it was resolved from (`opus`). */
  set: string;
  /** What Claude Code runs (`claude-opus-5-6`). */
  id: string;
  /** The image it was resolved in: another Claude Code may point the alias at another model. */
  version?: string;
}

/** A model for a short line: `opus 5.6` for `claude-opus-5-6`; anything else (an alias) as it is. */
export function shortModelName(model: string): string {
  const [, family, major, minor] = MODEL_ID.exec(model) ?? [];
  return family ? `${family} ${major}${minor ? `.${minor}` : ''}` : model;
}

/** The id of the model running for the setting `set` in the image `version`; null when it is not known (any more). */
export function runningModelId(
  running: RunningModel | undefined,
  set: string | undefined,
  version: string | undefined
): string | null {
  return running && running.set === set && running.version === version ? running.id : null;
}
