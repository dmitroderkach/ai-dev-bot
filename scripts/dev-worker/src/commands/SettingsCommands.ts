import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { inject, injectable } from '../di/decorators';
import { StateStore } from '../clients/aws/StateStore';
import { EFFORT_LEVELS, LANES, MODES, type LaneCode } from '../constants/chat';
import { BestEffort } from '../core/BestEffort';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import type { PlainTextKey } from '../i18n/catalogues';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { ClaudeModels } from '../services/ClaudeModels';
import type { InlineKeyboard } from '../types/telegram';
import type { ContextWindow, MetaFile, ResolvedSettings, SettingsFile } from '../types/settings';
import {
  effortKeyboard,
  laneSwitchRow,
  modeKeyboard,
  modeText,
  modelKeyboard,
  modelText,
  modelWithVersion,
  MODEL_PREVIOUS,
  previousModelsKeyboard,
} from '../utils/settings/SettingsKeyboards';
import {
  AUTO_COMPACT_CHOICES,
  LANE_SECTIONS,
  MODEL_CHOICES,
  SETTINGS_KEY,
  autoCompactState,
  describeControl,
  formatWindow,
  modelChoices,
  parseAutoCompactWindow,
  previousVersions,
  resolveSettings,
  settingsUpdate,
  splitLane,
  typedModel,
} from '../utils/Settings';
import { callbackData, escapeHtml, type ParsedCallback } from '../utils/telegram/TelegramFormat';

/** When a lane's new auto-compact window takes effect (Claude Code reads it at session start). */
export const NEXT_SESSION: Record<LaneCode, PlainTextKey> = {
  f: 'settings.nextSessionFastLane',
  w: 'settings.nextSessionWorker',
};
const ERROR_SHOWN_MAX = 200;

/** What the hosting lane does for these commands. */
export interface SettingsHost {
  /** The lane `/model <name>` / `/effort <level>` set when they name none, shown first. */
  lane: LaneCode;
  /** The worker's meta.json (the old settings, a fallback). */
  readMeta(): Promise<MetaFile | null>;
  /** The host's own lane takes a change in its live session; false when it refused (nothing is written then). */
  applyLive(lane: LaneCode, patch: Record<string, unknown>): Promise<boolean>;
  /** The other lane is told about a change of its lane; returns a line for the owner. */
  notifyOther(lane: LaneCode, patch: Record<string, unknown>): Promise<string>;
  /** How this lane starts Claude Code (a typed model id is checked with it before it is saved). */
  claudeProcess(): Options;
  /** The lane's auto-compact window in force now, for /autocompact. */
  windowInForce(lane: LaneCode): Promise<ContextWindow | null>;
}

/** A view of one command: its HTML and buttons. */
interface View {
  html: string;
  keyboard: InlineKeyboard;
  pending?: boolean;
}

/**
 * `/model`, `/effort`, `/autocompact` and `/mode` for both lanes: the same buttons in the fast lane and in the worker,
 * with a lane switch (⚡ Fast lane / 🛠 Worker). A change is written to the lane's section of `state/settings.json`; the
 * host applies a change of its own lane to its live session and tells the other lane about a change of its lane.
 * Typed, they may name the lane first (`/model worker claude-opus-5-5`); without one they set the lane that answers.
 * `/mode` is the worker's only: the fast lane always just reads. The host sets `host` before the first command.
 */
@injectable()
export class SettingsCommands {
  private readonly logger: Logger;
  public host: SettingsHost = {
    lane: 'f',
    readMeta: async () => null,
    applyLive: async () => true,
    notifyOther: async () => '',
    claudeProcess: () => ({}),
    windowInForce: async () => null,
  };

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(StateStore) private readonly store: StateStore,
    @inject(ClaudeModels) private readonly models: ClaudeModels,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('SettingsCommands');
  }

  /** The emoji and the name of a lane in the chat language. */
  private laneName(lane: LaneCode): { emoji: string; lane: string } {
    return { emoji: LANES[lane].emoji, lane: this.i18n.t(LANES[lane].name) };
  }

  /** Every setting resolved (settings.json, the old meta.json, the defaults); an unreadable file counts as none. */
  public async current(): Promise<ResolvedSettings> {
    const [settings, meta] = await Promise.all([
      this.bestEffort.run({ reason: 'settings read', service: 'S3', operation: 'getObject' }, () =>
        this.store.getJson<SettingsFile>(SETTINGS_KEY)
      ),
      this.bestEffort.run({ reason: 'meta read', service: 'S3', operation: 'getObject' }, () =>
        this.host.readMeta()
      ),
    ]);
    return resolveSettings(settings ?? null, meta ?? null);
  }

  private laneOf(value: string): LaneCode {
    return value === 'w' || value === 'f' ? value : this.host.lane;
  }

  private async laneSettings(lane: LaneCode): Promise<Record<string, unknown>> {
    return (await this.current())[LANE_SECTIONS[lane]] as unknown as Record<string, unknown>;
  }

  private async modelView(lane: LaneCode): Promise<View> {
    const [{ model }, resolved] = await Promise.all([this.laneSettings(lane), this.resolved()]);
    const choices = modelChoices(this.i18n);
    const keyboard = modelKeyboard(this.i18n, choices, String(model), { lane, resolved });
    keyboard.inline_keyboard.push(laneSwitchRow(this.i18n, 'model', lane));
    const header = this.i18n.t('settings.modelHeader', this.laneName(lane));
    return { html: modelText(this.i18n, choices, String(model), { header, resolved }), keyboard };
  }

  /** What the aliases stand for (this lane's Claude Code: both lanes run one image). */
  private resolved(): Promise<Record<string, string>> {
    return this.models.resolved(this.host.claudeProcess());
  }

  /** The previous versions of `/model` ("Previous versions"). */
  private async previousModelsView(lane: LaneCode): Promise<View> {
    const [{ model }, resolved] = await Promise.all([this.laneSettings(lane), this.resolved()]);
    const header = this.i18n.t('settings.modelHeader', this.laneName(lane));
    return {
      html: `${header}: <b>${escapeHtml(modelWithVersion(String(model), resolved))}</b>\n\n${this.i18n.t('settings.modelPreviousHint')}`,
      keyboard: previousModelsKeyboard(this.i18n, previousVersions(resolved), String(model), lane),
    };
  }

  /**
   * A model chosen for a lane: an id only Claude knows is checked first (the buttons' aliases always work). `refusal`:
   * why the previous model stays; `note`: what the owner should know of the change.
   */
  private async chooseModel(
    lane: LaneCode,
    model: string
  ): Promise<{ ok: boolean; note: string; refusal?: string }> {
    const verdict = MODEL_CHOICES.some((choice) => choice.value === model)
      ? 'accepted'
      : await this.models.check(model, this.host.claudeProcess());
    if (verdict === 'refused') {
      const refusal = this.i18n.t('settings.modelUnknown', {
        ...this.laneName(lane),
        model,
        current: String((await this.laneSettings(lane)).model),
      });
      return { ok: false, note: '', refusal };
    }
    const { ok, note } = await this.change(lane, { model });
    const unchecked = verdict === 'unchecked' ? this.i18n.t('settings.modelNotChecked') : '';
    return { ok, note: ok ? [note, unchecked].filter(Boolean).join('; ') : note };
  }

  /** A `/model` button: an alias (its index), a version (its id), the previous versions or back to the aliases. */
  private async modelButton(lane: LaneCode, id: string): Promise<{ view: View; note: string }> {
    if (id === MODEL_PREVIOUS) return { view: await this.previousModelsView(lane), note: '' };
    const model = MODEL_CHOICES[Number(id)]?.value ?? (id === 'show' ? null : typedModel(id));
    if (!model) return { view: await this.modelView(lane), note: '' };
    const { note, refusal } = await this.chooseModel(lane, model);
    // A refused version: the other ones stay at hand
    if (refusal) return { view: await this.previousModelsView(lane), note: refusal };
    return { view: await this.modelView(lane), note };
  }

  private async effortView(lane: LaneCode): Promise<View> {
    const { model, effort } = await this.laneSettings(lane);
    const html = this.i18n.t('settings.effortView', {
      ...this.laneName(lane),
      effort: escapeHtml(effort ?? this.i18n.t('settings.modelDefault')),
      model: escapeHtml(model),
    });
    const keyboard = effortKeyboard(this.i18n, EFFORT_LEVELS, (effort as string | null) ?? null, {
      lane,
    });
    keyboard.inline_keyboard.push(laneSwitchRow(this.i18n, 'effort', lane));
    return { html, keyboard };
  }

  /** The /autocompact message of a lane: the window set, the one in force, the buttons and the lane switch. */
  private async autoCompactView(lane: LaneCode): Promise<View> {
    const set = (await this.laneSettings(lane)).autoCompactWindow as number | null;
    const live = await this.bestEffort.run(
      { reason: 'auto-compact window in force', service: 'Claude', operation: 'getContextUsage' },
      () => this.host.windowInForce(lane)
    );
    const state = autoCompactState(this.i18n, set, { inForce: live?.window, source: live?.source });
    const lines = [
      this.i18n.t('settings.autoCompactHeader', {
        ...this.laneName(lane),
        state: escapeHtml(state.text),
      }),
    ];
    if (typeof live?.window === 'number')
      lines.push(
        this.i18n.t('settings.autoCompactInForce', { window: formatWindow(live.window) }) +
          (typeof live.threshold === 'number'
            ? this.i18n.t('settings.autoCompactThreshold', {
                threshold: formatWindow(live.threshold),
              })
            : '')
      );
    if (state.pending)
      lines.push(
        this.i18n.t('settings.autoCompactNewValue', { when: this.i18n.t(NEXT_SESSION[lane]) })
      );
    lines.push(this.i18n.t('settings.autoCompactHint'));
    const row = AUTO_COMPACT_CHOICES.map((choice) => ({
      text: `${choice.value === set ? '✅ ' : ''}${choice.value === null ? this.i18n.t('settings.autoCompactButtonAuto') : formatWindow(choice.value)}`,
      callback_data: callbackData('acw', choice.id, lane),
    }));
    return {
      html: lines.join('\n'),
      keyboard: { inline_keyboard: [row, laneSwitchRow(this.i18n, 'acw', lane)] },
      pending: state.pending,
    };
  }

  private async modeView(): Promise<View> {
    const { mode } = await this.laneSettings('w');
    return {
      html: `${this.i18n.t('settings.modeHeader')}${modeText(this.i18n, String(mode))}`,
      keyboard: modeKeyboard(this.i18n, String(mode)),
    };
  }

  /**
   * Change a lane's setting: the host's own lane is applied to its session first (a refusal writes nothing), then the
   * lane's section of settings.json; the other lane is told.
   */
  private async change(
    lane: LaneCode,
    patch: Record<string, unknown>
  ): Promise<{ ok: boolean; note: string }> {
    if (lane === this.host.lane && !(await this.host.applyLive(lane, patch)))
      return { ok: false, note: '' };
    try {
      await this.store.updateJson<SettingsFile>(SETTINGS_KEY, settingsUpdate(lane, patch));
    } catch (error) {
      this.logger.warn('settings write failed', { error });
      await this.chat.say(
        this.i18n.t('settings.notSaved', {
          error: String((error as Error).message ?? error).slice(0, ERROR_SHOWN_MAX),
        })
      );
      return { ok: false, note: '' };
    }
    const note = lane === this.host.lane ? '' : await this.host.notifyOther(lane, patch);
    return { ok: true, note };
  }

  private async confirm(
    lane: LaneCode,
    patch: Record<string, unknown>,
    note: string
  ): Promise<void> {
    await this.chat.say(
      `${LANES[lane].emoji} ${this.i18n.t(LANES[lane].name)}: ${describeControl(this.i18n, patch)}${note ? ` (${note})` : ''}`
    );
  }

  private async modelCommand(argument: string, lane: LaneCode): Promise<void> {
    if (!argument) {
      const { html, keyboard } = await this.modelView(lane);
      await this.chat.sayHtml(html, keyboard);
      return;
    }
    const model = typedModel(argument);
    if (!model) {
      await this.chat.say(this.i18n.t('settings.modelUsage'));
      return;
    }
    const { ok, note, refusal } = await this.chooseModel(lane, model);
    if (refusal) await this.chat.say(refusal);
    if (ok)
      await this.confirm(lane, { model: modelWithVersion(model, await this.resolved()) }, note);
  }

  private async effortCommand(argument: string, lane: LaneCode): Promise<void> {
    const level = argument.toLowerCase();
    if (!level) {
      const { html, keyboard } = await this.effortView(lane);
      await this.chat.sayHtml(html, keyboard);
      return;
    }
    if (level !== 'default' && !EFFORT_LEVELS.includes(level)) {
      await this.chat.say(this.i18n.t('settings.effortUsage'));
      return;
    }
    const patch = { effort: level === 'default' ? null : level };
    const { ok, note } = await this.change(lane, patch);
    if (ok) await this.confirm(lane, patch, note);
  }

  private async autoCompactCommand(argument: string, lane: LaneCode): Promise<void> {
    if (!argument) {
      const { html, keyboard } = await this.autoCompactView(lane);
      await this.chat.sayHtml(html, keyboard);
      return;
    }
    const parsed = parseAutoCompactWindow(argument);
    if (parsed.error !== undefined) {
      await this.chat.say(this.i18n.t('settings.autoCompactUsage'));
      return;
    }
    const patch = { autoCompactWindow: parsed.value };
    const { ok, note } = await this.change(lane, patch);
    if (!ok) return;
    // Claude Code takes the window at session start: say when the one set is not in force yet
    const live = await this.bestEffort.run(
      { reason: 'auto-compact window in force', service: 'Claude', operation: 'getContextUsage' },
      () => this.host.windowInForce(lane)
    );
    const state = autoCompactState(this.i18n, parsed.value, {
      inForce: live?.window,
      source: live?.source,
    });
    const applies = state.pending
      ? this.i18n.t('settings.appliesWhen', { when: this.i18n.t(NEXT_SESSION[lane]) })
      : '';
    await this.confirm(lane, patch, [note, applies].filter(Boolean).join('; '));
  }

  private async modeCommand(argument: string): Promise<void> {
    const mode = argument.toLowerCase();
    if (!mode) {
      const { html, keyboard } = await this.modeView();
      await this.chat.sayHtml(html, keyboard);
      return;
    }
    if (!MODES[mode]) {
      await this.chat.say('ℹ️ /mode bypass | auto | manual | plan');
      return;
    }
    const { ok, note } = await this.change('w', { mode });
    if (ok) await this.confirm('w', { mode }, note);
  }

  /** `/model`, `/effort`, `/autocompact` [lane] [argument], `/mode` [argument]; false for any other command. */
  public async handleCommand(name: string, argument = ''): Promise<boolean> {
    const perLane: Record<string, (argument: string, lane: LaneCode) => Promise<void>> = {
      model: (a, lane) => this.modelCommand(a, lane),
      effort: (a, lane) => this.effortCommand(a, lane),
      autocompact: (a, lane) => this.autoCompactCommand(a, lane),
    };
    if (perLane[name]) {
      const { lane, rest } = splitLane(argument);
      await perLane[name](rest, lane ?? this.host.lane);
      return true;
    }
    if (name !== 'mode') return false;
    await this.modeCommand(argument.trim());
    return true;
  }

  /**
   * A button of these commands (`model:<index|id|previous|show>:<lane>`, `effort:<level|show>:<lane>`, `acw:<choice|show>:<lane>`,
   * `mode:<mode>`); the message is edited to show the lane's setting now. False for any other button.
   */
  public async handleCallback(
    messageId: number,
    { kind, id, value }: ParsedCallback
  ): Promise<boolean> {
    if (kind === 'model' || kind === 'effort') {
      const lane = this.laneOf(value);
      let note = '';
      let view: View;
      if (kind === 'model') {
        ({ view, note } = await this.modelButton(lane, id));
      } else {
        if (id === 'default' || EFFORT_LEVELS.includes(id))
          ({ note } = await this.change(lane, { effort: id === 'default' ? null : id }));
        view = await this.effortView(lane);
      }
      const { html, keyboard } = view;
      await this.chat.editHtml(
        messageId,
        note ? `${html}\n\n<i>${escapeHtml(note)}</i>` : html,
        keyboard
      );
      return true;
    }
    if (kind === 'acw') {
      const lane = this.laneOf(value);
      const choice = AUTO_COMPACT_CHOICES.find((item) => item.id === id);
      let note = '';
      if (choice) ({ note } = await this.change(lane, { autoCompactWindow: choice.value }));
      const { html, keyboard, pending } = await this.autoCompactView(lane);
      // The view already says when it applies: the other lane's note would say it a second time
      const extra = note && !pending ? `\n\n<i>${escapeHtml(note)}</i>` : '';
      await this.chat.editHtml(messageId, `${html}${extra}`, keyboard);
      return true;
    }
    if (kind === 'mode') {
      // Also the current mode: pressing it again re-applies it to the session (resync)
      let note = '';
      if (MODES[id]) ({ note } = await this.change('w', { mode: id }));
      const { html, keyboard } = await this.modeView();
      await this.chat.editHtml(
        messageId,
        note ? `${html}\n\n<i>${escapeHtml(note)}</i>` : html,
        keyboard
      );
      return true;
    }
    return false;
  }
}
