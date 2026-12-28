# pi-apply-edits

Ask [Pi](https://pi.dev) to change several text files in one request. Pi can show you a preview, preserve existing formatting such as line endings, and tell you which files changed.

This single package supports all three Pi runtimes: official and [Fitch Pi](https://github.com/fitchmultz/pi) coding-agent, Pi Durable, and Pi Roam.

![Pi previews or writes changes and reports a result for each file.](https://raw.githubusercontent.com/fitchmultz/pi-apply-edits/main/.github/readme/editing-flow.png)

## Install and try it (Pi coding-agent)

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.9.0 or later with Node.js 24.22.3+ within 24.x or 26.13.1+. CI qualifies official Pi 1.12.0 and latest plus Fitch Pi main on Node 26; Node 24 remains within the declared range but is not CI-qualified. Check the [platform requirements](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/reference.md#requirements) for replacing existing files.

```sh
pi install npm:@fitchmultz/pi-apply-edits
pi
```

To install from Git instead, use `pi install git:github.com/fitchmultz/pi-apply-edits`.

In Pi, try:

> Preview replacing oldName with newName in src/a.ts and src/b.ts using replace_text. Show me the diff without writing the files.

After reviewing the diff, ask Pi to apply the changes.

## Pi Durable

Use `@fitchmultz/pi-apply-edits/durable` with either official or fork `@earendil-works/pi-durable` (`>=1.12.0`).

```ts
import {
  applyEditsExtension,
  createApplyEditsExtension,
  createApplyEditsTools,
  withEnvMutationQueue,
} from "@fitchmultz/pi-apply-edits/durable";

// Register the default extension (tools + model-aware prompt section)
registry.install(applyEditsExtension);

// Or customize the extension name, register only the tools, or share the per-env queue
const customExtension = createApplyEditsExtension({ name: "my-apply-edits" });
const tools = createApplyEditsTools();
```

Tools execute strictly through the conversation's `ExecutionEnv` (`api.env`) and coordinate overlapping writes per `env.id` with `withEnvMutationQueue`.

## Pi Roam

Use the bundled Roam plugin with `@earendil-works/pi-roam` (`>=1.12.0`) and Node.js `>=26.15.1`. Install it from npm, Git, or a local checkout:

```sh
pi-roam plugin install npm:@fitchmultz/pi-apply-edits
pi-roam plugin install https://github.com/fitchmultz/pi-apply-edits
pi-roam plugin install /path/to/pi-apply-edits
```

The plugin registers `apply_patch`, `replace_text`, and `write_files` directly in the conversation environment, adds per-workspace tool switches in Settings (`fitchmultz.apply-edits.tools`), and renders expandable per-file diff cards in the transcript.

## What Pi can do

- **`apply_patch`** edits, creates, moves, or deletes files.
- **`replace_text`** replaces matching text or inserts text at a specific location.
- **`write_files`** creates files or replaces their entire contents.

Pi chooses the tool. All three support previews, except when a model sends raw patch text directly to `apply_patch`, which always applies it. Creating or moving a file won’t overwrite another file.

Pi plans all edits to each file before writing it. **A batch can partly succeed.** If a file fails, check the results and any recovery paths before retrying.

## Compatibility and limits

On Pi coding-agent, the extension normally hides Pi’s built-in `edit` and `write` when its own tools can replace files. Start Pi with `--apply-edits-with-builtins` to keep both sets. Unsupported filesystems can bring the built-ins back. On Pi Durable and Pi Roam, tool visibility is managed by the host registry or Settings (`fitchmultz.apply-edits.tools`), and file I/O runs through `ExecutionEnv` (`api.env`).

Apple Silicon macOS and Linux are tested. Android/Termux needs additional utilities. Windows support is best-effort; please report issues or send a PR. On Windows with Pi coding-agent, use Pi’s built-ins to replace existing files.

Fitch Pi includes `change_dir`. On official Pi coding-agent, the [archived standalone companion](https://github.com/fitchmultz/pi-change-working-dir) version 0.5.0 or later provides directory changes. Paths can reach outside the working directory, so check them before approving edits.

## More docs

- [Examples, exports, previews, file results, and backend guarantees](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/reference.md)
- [Development](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/development.md) · [Changelog](https://github.com/fitchmultz/pi-apply-edits/blob/main/CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-apply-edits/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.

## License

[MIT](https://github.com/fitchmultz/pi-apply-edits/blob/main/LICENSE). Parser portions are also covered by [Apache-2.0](https://github.com/fitchmultz/pi-apply-edits/blob/main/LICENSE-codex).
