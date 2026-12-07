import { injectable } from '../../di/decorators';

/** The voice settings both lanes share (state/settings.json `shared`). */
export interface VoicePreferences {
  voiceMode?: string;
  voiceName?: string;
  voiceModel?: string;
}

/**
 * The voice settings as the lane keeps them: read by the voice service on every use, changed by `/voice`. Each lane
 * loads them (`load`) and says how a change is saved (`persist`: the fast lane writes settings.json and tells a
 * running worker).
 */
@injectable()
export class VoiceSettings {
  private current: VoicePreferences = {};
  /** Saves a change (set by the lane's root); a failed save is the lane's to report. */
  public persist: (patch: VoicePreferences) => void = () => undefined;

  public get(): VoicePreferences {
    return this.current;
  }

  /** The settings read from the state bucket (no save). */
  public load(value: VoicePreferences): void {
    this.current = { ...value };
  }

  /** A change made by the owner: kept and saved. */
  public set(patch: VoicePreferences): void {
    this.current = { ...this.current, ...patch };
    this.persist(patch);
  }
}
