# How we choose and evaluate editing tools

Pi offers the same three editing tools to both families. It changes the advice about which to use, not what the model can do.

## Disclosed training evidence

The disclosures below do not specify the complete editing interface used to train GPT-6.3 Astra, Gemini Helium or Gemini 4 Neon.

- **OpenAI:** The [GPT-5-Codex addendum](https://openai.com/index/gpt-5-system-card-addendum-gpt-5-codex/) describes reinforcement learning on real coding tasks with iterative testing. The [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide) explicitly says the model was trained to excel at its `apply_patch` diff format. That is stronger evidence than the existence of a patch tool, but applies to the models the guide covers.
- **Gemini 4:** The [Argon card](https://deepmind.google/models/model-cards/gemini-4-argon/) describes SFT, RL, and preference post-training on multi-step reasoning; [Carbon](https://deepmind.google/models/model-cards/gemini-4-carbon/), [Hydrogen](https://deepmind.google/models/model-cards/gemini-4-hydrogen/), [Neon](https://deepmind.google/models/model-cards/gemini-4-neon/), and [Helium](https://deepmind.google/models/model-cards/gemini-helium/) trace that lineage without naming an edit schema. Melvin Johnson’s [talk transcript](https://ai.engineer/api/code/reading-download/transcripts/melvin-johnson.md) describes multi-file SWE tasks graded with commit-extracted rubrics and hidden tests.
- **Earlier Google work:** [Gemini 2.5 §2.4](https://arxiv.org/html/2507.06261v3) describes reinforcement learning in multi-step environments with tool use. The separate [Gemini for Google study](https://arxiv.org/html/2605.16517) reports relative improvements over its baseline on search/replace blocks and a slight decline on unified diffs. Those are relative scores for another model, not a head-to-head comparison of formats on Gemini 4.

## First-party implementations

- **OpenAI:** The [Apply Patch guide](https://developers.openai.com/api/docs/guides/tools-apply-patch) shows `gpt-6.3-astra` emitting structured `apply_patch_call` V4A ops (`create_file`, `update_file`, `delete_file`). Codex CLI defines a freeform [Lark grammar](https://github.com/openai/codex/blob/b8f3e6d9ac874b60daaae31998d45342d06bc2c6/codex-rs/core/assets/tools/apply_patch.lark) and [`seek_sequence.rs`](https://github.com/openai/codex/blob/b8f3e6d9ac874b60daaae31998d45342d06bc2c6/codex-rs/apply-patch/src/seek_sequence.rs), taking the first sequential match across exact, `trim_end`, `trim`, and Unicode-normalized passes.
- **Google:** [Managed agents](https://aistudio.google.com/docs/changelog) added `replace_file_content` with a line range, target text and replacement. [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/edit.ts) uses `old_string`, `new_string` and `allow_multiple`, with exact matching and more flexible fallbacks. [Google's Helium guide](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-helium) recommends function calling or schemas over prompting for raw JSON. None of this proves which representation Gemini was trained on.

## Pi transport and design choices

We inspected the actual requests and replies in a controlled Pi session:

- **GPT:** Astra received a custom grammar-constrained tool (`openai_lark`, patch text only). Context diffs avoid repeating entire blocks or escaping a patch inside JSON. The built-in Responses tool is a different interface.
- **Gemini:** Both `gemini-helium` and `gemini-4-helium` returned `responseModel: gemini-helium`. Both received JSON functions, including a string `input` for `apply_patch`. Pi therefore recommends compact, grouped literal replacements to both names and to Neon. It still offers patches for moves and deletes. This is a design inference, not an assertion that one format always wins.
- **No guessing duplicates:** Unlike Codex’s first-hit `seek_sequence`, `apply_patch` requires unique remaining context (with chunk sequence feasibility), and `replace_text` requires uniqueness unless `all: true`.
- **No retyping:** Focused patches, grouped `edits[]`, `endText` ranges, and `insert` anchors avoid rewrites and preserve BOM, line endings, and untouched bytes.
- **Approval safety:** Paths bind to the admitted directory before approval hooks; `preview: true` skips writes, staging, and probes; scoped-instruction hosts can stop edits pre-mutation.
- **Nested calls:** An executed edit can resolve with an error receipt even if the surrounding script succeeds. Check `error`, `modifiedFiles` and file statuses before doing dependent work.

## Field methodology

Run [paired checks](development.md#ab-evaluation-harness) with the same task, model, effort and host on both sides. Compare the first editing turn and final files separately against the intended change. A clean tool receipt alone cannot establish either.
