/** The process environment as read by Config (core/Config) and the on-call's secret scrubbing (utils/workflows/ScrubSecrets). */
export type Environment = Record<string, string | undefined>;
