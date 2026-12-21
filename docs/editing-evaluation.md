# How we choose and evaluate editing tools

Pi offers the same three editing tools to both families. It changes the advice about which to use, not what the model can do.

## Disclosed training evidence

The disclosures below do not specify the complete editing interface used to train GPT-6.3 Astra, Gemini Helium or Gemini 4 Neon.

- **OpenAI:** The [GPT-5-Codex addendum](https://openai.com/index/gpt-5-system-card-addendum-gpt-5-codex/) describes reinforcement learning on real coding tasks with iterative testing. The [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide) explicitly says the model was trained to excel at its `apply_patch` diff format. That claim applies to the Codex models the guide covers. [Astra’s system card](https://deploymentsafety.openai.com/gpt-6-3-astra) describes reinforcement learning for reasoning. OpenAI [says its built-in tool shapes, behaviors and outputs are used in post-training](https://developers.openai.com/api/docs/guides/deployment-checklist), without specifying how often Astra saw Pi’s particular patch format.
- **Gemini 4:** The [Argon card](https://deepmind.google/models/model-cards/gemini-4-argon/) describes instruction tuning, reinforcement learning on multi-step tasks and human-preference data; [Carbon](https://deepmind.google/models/model-cards/gemini-4-carbon/), [Hydrogen](https://deepmind.google/models/model-cards/gemini-4-hydrogen/), [Neon](https://deepmind.google/models/model-cards/gemini-4-neon/), and [Helium](https://deepmind.google/models/model-cards/gemini-helium/) trace that lineage without naming an edit schema. Melvin Johnson’s [talk transcript](https://ai.engineer/api/code/reading-download/transcripts/melvin-johnson.md) describes multi-file SWE tasks graded with commit-extracted rubrics and hidden tests.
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

## What the models chose without a recommendation

In December 2026 we removed the tool-selection guideline and repeated six historical edits twice with each declaration order. We checked the outgoing system instructions and tool order. All 72 trials used the same descriptions, native transports and medium reasoning. These are first mutation **choices**, not forced-format accuracy comparisons:

| Model         | Patch listed first | Replacement listed first |
| ------------- | -----------------: | -----------------------: |
| GPT-6.3 Astra |        10/12 patch |              10/12 patch |
| Gemini Helium |  10/12 replacement |        11/12 replacement |
| Gemini 4 Neon |   8/12 replacement |        12/12 replacement |

All other choices used the other representation. The same six tasks recur, and the provider transports differ. The choices support different defaults in Pi, not a claim about training. In 7 of 8 Gemini runs on one schema edit, the model also changed an unrequested serializer in the same file. Every call could succeed and still miss the target.

## Direct editing: what changed between rounds

We compared the installed [1.1.32 baseline](https://github.com/fitchmultz/pi-apply-edits/commit/3456cd26fd2cb3e1b11e45634eeb685e923625a8) with the revision in isolated Pi CLI sessions. The 19 tasks use real before/after Git blobs, including unchanged neighbors. We ran each task five times per model and arm, interleaving arms, with medium reasoning. These are 19 different tasks, not 95 independent examples. The models could use the shell. Read errors and failed Git commands in partial snapshots count toward cost.

In the first round, four tasks were held back from prompt development. Across both Gemini models, exact first turns rose from 161 to 174 of 190, final completions from 175 to 180, and retries after editor errors fell from 13 to 4. Tokens per completion fell from 52,003 to 41,948, including the cost of unfinished work. On the four held-back tasks, both versions scored 39/40 first and 40/40 final. The ten remaining Gemini misses all involved the same unrequested serializer change. This led us to test stronger guidance about leaving adjacent code alone.

Astra finished 95/95 on both versions but moved the file and then edited it in separate turns in four baseline and five revised runs, once using the shell. The first-turn score was 91 → 89 of 95. Two connection errors on a single revised run returned no usage, so the gate withheld its token comparison. We tested guidance to include the edits in the move section rather than treating a two-step operation as a failed edit. After inspecting this round, the original four tasks were no longer unseen.

## Editing inside Codemode

We ran four historical tasks five times per arm with the real nested tools. One task explicitly required the patch tool; three allowed any editor. The shell was disabled. The models were asked to use Codemode, and all 96 edit attempts were nested. We graded the first mutation turn and final tree separately, including neighboring files. Tokens include all assistant turns and cache reads, divided by exact completions. Baseline: [1.1.32](https://github.com/fitchmultz/pi-apply-edits/commit/3456cd26fd2cb3e1b11e45634eeb685e923625a8).

| Model         | Exact first turn | Exact final | Retries after errors | Tokens/completion |
| ------------- | ---------------: | ----------: | -------------------: | ----------------: |
| GPT-6.3 Astra |    10 → 20 of 20 |     20 → 20 |               11 → 0 |   22,214 → 15,327 |
| Gemini Helium |    17 → 18 of 20 |     20 → 20 |                3 → 0 |   48,345 → 46,126 |

Ten baseline GPT calls passed raw patch strings that the adapter rejected. The revised adapter accepted those calls; first-turn accuracy improved in all five repeats. Helium’s remaining two first turns missed inline fields and needed a second edit despite clean receipts. One extra first-turn success is too small to establish a general Gemini gain. Across both models, 74 → 98 of 100 target paths were exact on the first turn. All were exact at completion with no unexpected paths.
