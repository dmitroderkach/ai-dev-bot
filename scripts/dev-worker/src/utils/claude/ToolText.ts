/** A tool call in one line, as both lanes show it. */
const TOOL_DETAIL_MAX = 120;

/** "Bash: npm test" for a tool call (the first line of its main argument). */
export function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const detail =
    input.command ??
    input.file_path ??
    input.pattern ??
    input.url ??
    input.description ??
    input.path ??
    '';
  const text = String(detail);
  return `${name}${text ? `: ${text.split('\n')[0].slice(0, TOOL_DETAIL_MAX)}` : ''}`;
}
