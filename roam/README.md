# Apply Edits

Focused patch, replacement, write, and preview tools for Pi.

Apply Edits gives sessions direct `apply_patch`, `replace_text`, and `write_files` tools that execute in the conversation's environment, together with per-workspace tool switches in Settings and rich per-file diff cards in the transcript.

## What it adds

- **Apply Edits tools** (kind `fitchmultz.apply-edits.tools`): a configuration thing controlling which of `apply_patch`, `replace_text`, `write_files`, and `manage` are switched off. A global default is seeded with all tools enabled, and any workspace or session can override it.
- **Direct editing tools**: `apply_patch` for unified patch blocks (create, update, move, and delete), `replace_text` for targeted literal, anchor, and range edits, and `write_files` for full-file creation and replacement. All three support read-only `preview: true`.
- **Transcript cards**: per-file status badges, line count deltas, warnings, clickable file links, and syntax-highlighted expandable diffs.
