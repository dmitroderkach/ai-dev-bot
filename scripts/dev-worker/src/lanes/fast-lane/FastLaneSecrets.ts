/** The fast lane's secrets (the on-call secret), in memory only: never env vars (a child could read /proc/1/environ). */
export class FastLaneSecrets {
  constructor(
    public readonly claudeToken: string,
    public readonly botToken: string,
    public readonly chatId: string,
    public readonly githubToken: string | null,
    public readonly googleKey: string | null
  ) {}

  /** From the secret's JSON (claude_code_oauth_token, telegram_bot_token, telegram_chat_id, github_read_token, google_tts_api_key). */
  public static fromJson(text: string): FastLaneSecrets {
    const value = JSON.parse(text) as Record<string, string | undefined>;
    return new FastLaneSecrets(
      String(value.claude_code_oauth_token ?? ''),
      String(value.telegram_bot_token ?? ''),
      String(value.telegram_chat_id ?? ''),
      (value.github_read_token ?? '').trim() || null,
      (value.google_tts_api_key ?? '').trim() || null
    );
  }

  /** Every secret value (the isolation self-check looks for them in Claude Code's environment). */
  public values(): string[] {
    return [this.claudeToken, this.botToken, this.githubToken, this.googleKey].filter(
      (value): value is string => Boolean(value)
    );
  }
}
