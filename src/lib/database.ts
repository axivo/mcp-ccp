/**
 * Database error helpers
 *
 * @module lib/database
 * @author AXIVO
 * @license BSD-3-Clause
 */

/**
 * Where the database is
 */
export type DatabaseAddress = {
  host: string;
  port: number;
};

/**
 * Says what a database error means to who called a tool
 *
 * @class Database
 */
export class Database {
  private static readonly outdated = ['3D000', '3F000', '42703', '42704', '42883', '42P01'];
  private static readonly refused = ['CONNECT_TIMEOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'];
  static readonly unreachable = [...Database.refused, 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECTION_ENDED', 'ECONNRESET', 'ETIMEDOUT'];

  /**
   * Gets the message for an error of the database
   *
   * A connection error counts only when it carries the port of the database,
   * so a failed call to another service with the same code is left alone. A
   * host name with several addresses fails with one error for each, with no
   * message of its own. An error the
   * database answered keeps its own words. A write that never connected saved
   * nothing, one cut off may or may not have. The caller says in its own words
   * what was to be done, and what still works without the database. The file is
   * the same in each server that has one, those words are theirs.
   *
   * @param {unknown} error - What was thrown
   * @param {DatabaseAddress} at - Host and port of the database
   * @param {string} [change] - What the call was to change, like `Your whisper was not sent`, left out for a read
   * @param {string} [still] - What works without the database, like `Reading and posting in Slack still work`
   * @returns {string | undefined} Message with what happened and what to do, `undefined` for an error that is not of the database
   */
  static getProblem(error: unknown, at: DatabaseAddress, change?: string, still?: string): string | undefined {
    const { code, errors, message, name, port } = (error ?? {}) as { code?: string; errors?: { port?: number }[]; message?: string; name?: string; port?: number };
    if (!code) {
      return undefined;
    }
    if (name === 'PostgresError') {
      return `The database said: ${message} (${code}).${Database.outdated.includes(code) ? ' Run `update` to bring the schema up to date.' : ''}`;
    }
    if (!Database.unreachable.includes(code) || (port ?? errors?.[0]?.port) !== at.port) {
      return undefined;
    }
    const lost = Database.refused.includes(code) ? ` ${change}.` : ' The connection was cut, so read before you try again.';
    return `The database at ${at.host}:${at.port} is not reachable (${code}), start it or check the settings file.${change ? lost : ''}${still ? ` ${still}.` : ''}`;
  }
}
