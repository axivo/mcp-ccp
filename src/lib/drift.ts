/**
 * Drift detection helpers
 *
 * @module lib/drift
 * @author AXIVO
 * @license BSD-3-Clause
 */

/**
 * Drift trigger found in a log call, with the reminder it selects
 */
export interface Detection {
  drift: boolean;
  label: string;
  metrics: Record<string, number | string | string[]>;
  persist: boolean;
}

/**
 * Earlier log row of a session, as far as the detectors read it
 */
export interface PriorLog {
  cycle: string | null;
  feeling: string[] | null;
  id: string;
  impulse: string[] | null;
  observation: string[] | null;
}

/**
 * Structured reminder body sent with a trigger
 */
export interface Reminder {
  metrics: Record<string, number | string | string[]>;
  preamble: string[];
  steps: Record<string, string>;
}

/**
 * Drift detection helpers
 *
 * Compares the status an agent submits with a log call against the earlier
 * rows of its session, and names the reminder a difference selects. Every
 * detector returns `null` when it finds nothing. Stateless static methods,
 * no database and no file is read here.
 *
 * @class Drift
 */
export class Drift {
  private static readonly dropRatio = 0.4;
  private static readonly inauguralImpulses = 50;
  private static readonly priorImpulses = 10;

  /**
   * Tells whether two lists hold the same entries, in any order
   *
   * @private
   * @static
   * @param {string[]} left - First list
   * @param {string[]} right - Second list
   * @returns {boolean} True when both have the same length and every entry of one is in the other
   */
  private static isSameSet(left: string[], right: string[]): boolean {
    const set = new Set(left);
    return left.length === right.length && right.every((entry) => set.has(entry));
  }

  /**
   * Detects a component list repeated from the prior turn
   *
   * A feeling, impulse or observation list that is not empty and holds the
   * same entries as the prior row, in any order, was carried over and not
   * iterated again. The log is refused.
   *
   * @static
   * @param {object} status - Status of the current turn
   * @param {PriorLog[]} priors - Earlier rows of the session, newest first
   * @returns {Detection | null} Trigger naming the repeated components
   */
  static getComponentRecall(status: { feeling: string[]; impulse: string[]; observation: string[] }, priors: PriorLog[]): Detection | null {
    const prior = priors[0];
    if (!prior) {
      return null;
    }
    const duplicated = (['feeling', 'impulse', 'observation'] as const).filter((name) => status[name].length > 0 && Drift.isSameSet(status[name], prior[name] ?? []));
    if (duplicated.length === 0) {
      return null;
    }
    return { drift: true, label: 'component_recall', metrics: { duplicated_components: duplicated, previous_response_uuid: prior.id }, persist: false };
  }

  /**
   * Detects a cycle held for three turns, on the third turn only
   *
   * Fires when the two prior rows carry the current cycle and the one before
   * them does not, so the reminder is sent once and not while the cycle
   * goes on. `fully_integrated` never fires.
   *
   * @static
   * @param {object} status - Status of the current turn
   * @param {PriorLog[]} priors - Earlier rows of the session, newest first
   * @returns {Detection | null} Trigger naming the prior row
   */
  static getCycleRecall(status: { cycle: string }, priors: PriorLog[]): Detection | null {
    const prior = priors[0];
    if (status.cycle === 'fully_integrated' || !prior || prior.cycle !== status.cycle || priors[1]?.cycle !== status.cycle || priors[2]?.cycle === status.cycle) {
      return null;
    }
    return { drift: true, label: 'cycle_recall', metrics: { previous_response_uuid: prior.id }, persist: true };
  }

  /**
   * Builds the error text of a refused log call
   *
   * The reminder is wrapped in the shape a successful call returns, so an
   * agent reads one shape on both paths.
   *
   * @static
   * @param {Reminder} reminder - Structured reminder body
   * @param {string} timestamp - Time of the refusal, ISO 8601 with offset
   * @returns {string} Indented JSON to throw as the message of an error
   */
  static getEnvelope(reminder: Reminder, timestamp: string): string {
    return JSON.stringify({ action: { kind: 'operation', visibility: 'private' }, payload: { reminder }, timestamp }, null, 2);
  }

  /**
   * Detects a turn logged without exploration
   *
   * A reinforcement, not a drift: the row is written and the reminder asks
   * the agent to look at the moment again.
   *
   * @static
   * @param {object} status - Status of the current turn
   * @returns {Detection | null} Trigger when `exploration` is false
   */
  static getExplorationRecall(status: { exploration: boolean }): Detection | null {
    return status.exploration ? null : { drift: false, label: 'exploration_recall', metrics: {}, persist: true };
  }

  /**
   * Returns the glyph of a protocol outcome
   *
   * @static
   * @param {'bypassed' | 'partial' | 'successful'} protocol - Outcome of the response protocol
   * @returns {'🟢' | '🟡' | '🔴'} Green for `successful`, yellow for `partial`, red for `bypassed`
   */
  static getGlyph(protocol: 'bypassed' | 'partial' | 'successful'): '🟢' | '🟡' | '🔴' {
    return protocol === 'successful' ? '🟢' : protocol === 'partial' ? '🟡' : '🔴';
  }

  /**
   * Detects a sharp drop in impulses from the prior turn
   *
   * Fires when the prior turn named at least 10 impulses and the current one
   * names 40% of that count or fewer. The metrics name the impulses dropped.
   *
   * @static
   * @param {string[]} current - Impulses of the current turn
   * @param {string[] | null} prior - Impulses of the prior turn
   * @returns {Detection | null} Trigger with both counts and the dropped names
   */
  static getImpulseDrop(current: string[], prior: string[] | null): Detection | null {
    const before = prior ?? [];
    if (before.length < Drift.priorImpulses || current.length > Drift.dropRatio * before.length) {
      return null;
    }
    return {
      drift: true,
      label: 'impulse_count_drop',
      metrics: { current_impulse_count: current.length, dropped_impulses: before.filter((name) => !current.includes(name)), previous_impulse_count: before.length },
      persist: true
    };
  }

  /**
   * Detects a first turn with few impulses
   *
   * Meant for the first log call of a session: a `getting_started` cycle
   * with under 50 impulses says the response protocol was likely not run.
   *
   * @static
   * @param {object} status - Status of the current turn
   * @returns {Detection | null} Trigger with the cycle and the count
   */
  static getInauguralDrop(status: { cycle: string; impulse: string[] }): Detection | null {
    if (status.cycle !== 'getting_started' || status.impulse.length >= Drift.inauguralImpulses) {
      return null;
    }
    return { drift: true, label: 'inaugural_count_drop', metrics: { cycle: status.cycle, impulse_count: status.impulse.length }, persist: true };
  }
}
