/**
 * Skill helpers
 *
 * @module lib/skill
 * @author AXIVO
 * @license BSD-3-Clause
 */

/**
 * One skill, as the `observation` table holds it
 */
export interface SkillRow {
  body: string;
  label?: string;
  parent: string;
}

/**
 * Skill helpers
 *
 * Builds the files of the skills a server carries from the rows of type
 * `skill` in the `observation` table. A row is one skill: `parent` is its
 * name, `label` its description and `body` the Markdown of its `SKILL.md`.
 * Stateless static methods, no instance required.
 *
 * @class Skill
 */
export class Skill {
  /**
   * Builds the skill files from their rows
   *
   * Each row becomes one `SKILL.md` with the frontmatter a host reads, the
   * name and the description, in front of the body. A description is one
   * line in the frontmatter, so its line breaks become spaces. A row with no
   * description is left out, a host cannot list a skill without one.
   *
   * @static
   * @param {SkillRow[]} rows - Rows of type `skill`
   * @returns {Record<string, string>} Skill files, each key a path like `setup/SKILL.md`
   */
  static getFiles(rows: SkillRow[]): Record<string, string> {
    const files = rows
      .filter((row) => row.label?.trim())
      .map((row) => [
        `${row.parent}/SKILL.md`,
        ['---', `name: ${row.parent}`, `description: ${row.label?.trim().replace(/\s*\n\s*/g, ' ')}`, '---', '', row.body.trimEnd(), ''].join('\n')
      ]);
    return Object.fromEntries(files);
  }
}
