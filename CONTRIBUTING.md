# Contributing to Picode

Bug fixes, documentation improvements, and reports from real agent sessions are welcome. For larger changes to the workflow or message protocol, [open an issue](https://github.com/ktappdev/picode/issues/new) first so we can agree on the scope.

## Report a bug

Include the Picode commit or version, `pi --version`, `node --version`, and your OS. If Rex is involved, include its version and explain which agent or pane was affected. Share the smallest set of steps that reproduces the problem, what you expected, and what happened instead.

If you have a workspace papercut in `.picode/issues.md`, include the relevant excerpt and the workspace context; IDs are only unique within a workspace. Redact credentials, private paths, prompts, and project data before sharing logs or session excerpts.

## Set up a checkout

Use Node.js 22.19 or newer. Fork the repo if you plan to submit a pull request, then clone your fork. To try the upstream checkout:

```bash
git clone https://github.com/ktappdev/picode.git
cd picode
npm install
```

To run the checkout in Pi without loading a second installed copy, start a worker in a disposable workspace. Run this from the checkout root, with Pi and a model provider already configured:

```bash
extension="$PWD/src/index.ts"
cd "$(mktemp -d)"
pi --no-extensions --extension "$extension" --picode-id builder-dev
```

A worker can start outside Rex. To test coordinator or pane behavior, run inside [Rex](https://www.superlogical.com/rex/docs/installation) with its `rex` CLI on `PATH`. Use Pi 1.7.0 or newer for native worker status. When testing multiple sessions, make sure each loads the checkout you intend to test.

## Run the checks

From the checkout root:

```bash
npx tsc --noEmit
npm run lint
npm run format:check
npm run test:unit
npm run test:mcp
```

These checks don't make model calls. For changes that depend on how a real model follows a prompt, run a focused smoke test and note the model and observed tool calls. `npm run test:e2e` makes real model calls; `npm run test:e2e:restate` needs Docker. See [TESTING.md](TESTING.md) before adding tests.

## Open a pull request

- Create a branch from `main` and keep the change focused.
- Explain the problem, what changed, and what you verified. Link the issue or include reproduction steps when relevant.
- Read [AGENTS.md](AGENTS.md) for the source map and conventions. Preserve compatibility for stored state, the envelope format, and public tool names.
- Don't include local session files, inbox data, credentials, or unrelated changes.
