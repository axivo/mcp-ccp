/**
 * Template helpers
 *
 * @module lib/template
 * @author AXIVO
 * @license BSD-3-Clause
 */

/**
 * Template helpers
 *
 * Fills the `{{name}}` tokens of a text stored in the database. Stateless
 * static methods, no instance required.
 *
 * @class Template
 */
export class Template {
  /**
   * Replaces every `{{name}}` token that has a value
   *
   * A token with no value is left as it is, so a text without tokens comes
   * back unchanged.
   *
   * @static
   * @param {string} text - Text with optional `{{name}}` tokens
   * @param {Record<string, string>} values - Value for each token name
   * @returns {string} Text with every known token replaced
   */
  static fill(text: string, values: Record<string, string>): string {
    return text.replace(/\{\{(\w+)\}\}/g, (token, name: string) => values[name] ?? token);
  }
}
