# CCP MCP Server Tests

Unit tests for the helpers the server is built on. Each test calls a helper with a known input and checks what comes back, so a change that breaks one is caught before the build reaches an agent.

### Running the Tests

Build the server and run every test with the runner built into Node:

```shell
npm test
```

A test file is TypeScript and Node runs it as it is, with no extra dependency.

### Layout

The folders of `test/` mirror those of `src/`, as in the MCP TypeScript SDK. The tests of `src/lib/` are in `test/lib/`, one file for each source file, named `<file>.test.ts`.

A test imports from `dist/`, not from `src/`, so it tests the code that ships:

```ts
import { Time } from '../../dist/lib/time.js';
```

### What Is Tested

The helpers of `src/lib/`, which need no database:

| File               | What it checks                                                          |
| ------------------ | ----------------------------------------------------------------------- |
| `database.test.ts` | A database error says what happened and what to do, others are left     |
| `drift.test.ts`    | Each drift detector fires on its case and stays silent on the others    |
| `skill.test.ts`    | A skill row becomes a `SKILL.md` file with its front matter             |
| `template.test.ts` | The `{{name}}` tokens of a text are filled, an unknown one is left      |
| `time.test.ts`     | A UTC time is written with the offset of a timezone                     |
| `usage.test.ts`    | The context usage and the plan usage limits are read from their files   |

`database.test.ts`, `skill.test.ts`, `time.test.ts` and `usage.test.ts` are the same files as in `mcp-slack`, as the source files they test are.

`usage.test.ts` sets `HOME` to a new folder before it reads anything, so it never touches the files of the computer, and it starts no `claude` process.

### What Is Not Tested

`Client`, `Mcp` and `McpTool` have no test file. They need a database, so they are checked by hand against a running server. A test that needs a database belongs in `test/server/`.

### Adding a Test

1. Create `test/<folder>/<file>.test.ts`, where `<folder>` is the folder of the source file under `src/`
2. Import `describe` and `test` from `node:test`, `assert` from `node:assert/strict`, and the code from `dist/`
3. Run `npm test`
