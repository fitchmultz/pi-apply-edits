# pi-apply-edits

Ask [Pi](https://pi.dev) to change several text files in one request. Pi can show you a preview, preserve existing formatting such as line endings, and tell you which files changed.

![Pi previews or writes changes and reports a result for each file.](https://raw.githubusercontent.com/fitchmultz/pi-apply-edits/main/.github/readme/editing-flow.png)

## Install and try it

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.9.0 or later with Node.js 24.22.3+ within 24.x or 26.13.1+. Check the [platform requirements](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/reference.md#requirements) for replacing existing files.

```sh
pi install npm:@fitchmultz/pi-apply-edits
pi
```

To install from Git instead, use `pi install git:github.com/fitchmultz/pi-apply-edits`.

In Pi, try:

> Preview replacing oldName with newName in src/a.ts and src/b.ts using replace_text. Show me the diff without writing the files.

After reviewing the diff, ask Pi to apply the changes.

## What Pi can do

- **`apply_patch`** edits, creates, moves, or deletes files.
- **`replace_text`** replaces matching text or inserts text at a specific location.
- **`write_files`** creates files or replaces their entire contents.

Pi chooses the tool. All three support previews, except when a model sends raw patch text directly to `apply_patch`, which always applies it. Creating or moving a file won’t overwrite another file.

Pi plans all edits to each file before writing it. **A batch can partly succeed.** If a file fails, check the results and any recovery paths before retrying.

## Compatibility and limits

The extension normally hides Pi’s built-in `edit` and `write` when its own tools can replace files. Start Pi with `--apply-edits-with-builtins` to keep both sets. Unsupported filesystems can bring the built-ins back.

Apple Silicon macOS and Linux are tested. Android/Termux needs additional utilities. Windows support is best-effort; please report issues or send a PR. On Windows, use Pi’s built-ins to replace existing files.

Fitch Pi includes `change_dir`. On official Pi, the [archived standalone companion](https://github.com/fitchmultz/pi-change-working-dir) version 0.5.0 or later provides directory changes. Paths can reach outside the working directory, so check them before approving edits.

## More docs

- [Examples, previews, file results, and filesystem guarantees](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/reference.md)
- [Development](https://github.com/fitchmultz/pi-apply-edits/blob/main/docs/development.md) · [Changelog](https://github.com/fitchmultz/pi-apply-edits/blob/main/CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-apply-edits/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.

## License

[MIT](https://github.com/fitchmultz/pi-apply-edits/blob/main/LICENSE). Parser portions are also covered by [Apache-2.0](https://github.com/fitchmultz/pi-apply-edits/blob/main/LICENSE-codex).
