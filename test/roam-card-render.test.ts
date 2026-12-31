import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { parseUnifiedDiff, sliceParsedDiff } from "../roam/diff-parser.ts";
import {
  type CompiledCardsModule,
  loadCompiledCardsModule,
  makeToolCall,
  renderCardDetail,
} from "./roam-plugin-support.ts";

function renderTraced(cards: CompiledCardsModule, call: ToolCall) {
  cards.cardTrace.links.length = 0;
  cards.cardTrace.colors.length = 0;
  const markup = renderCardDetail(cards, call);
  return {
    markup,
    links: [...cards.cardTrace.links],
    colors: [...cards.cardTrace.colors],
  };
}

nodeTest(
  "roam transcript cards render diffs, links, toggles, errors, and color windows",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);

    await t.test("diff gutter wraps sign, padding, and number in each lineLink", () => {
      const markup = renderCardDetail(
        cards,
        makeToolCall(
          "apply_patch",
          {},
          {
            details: {
              files: [
                {
                  path: "src/a.ts",
                  operation: "patch",
                  status: "applied",
                  diff: "@@ -7,5 +7,6 @@\n seven\n eight\n nine\n ten\n eleven\n+twelve",
                },
              ],
            },
          },
        ),
      );
      assert.ok(
        markup.includes(
          '<span class="gutter"><button aria-label="Open line 7" class="lineLink" data-apply-edits-line="7" type="button"><span>  <span class="lineNumber">7</span></span></button></span>',
        ),
      );
      assert.ok(
        markup.includes(
          '<span class="gutter"><button aria-label="Open line 12" class="lineLink" data-apply-edits-line="12" type="button"><span>+<span class="lineNumber">12</span></span></button></span>',
        ),
      );
    });

    await t.test(
      "effectiveShownLines and mergeDiffColors clamp stale ranges and handle plain/empty colors",
      () => {
        const { effectiveShownLines, sideShown, mergeDiffColors } = cards;

        const rawLines = ["@@ -1,100 +1,100 @@"];
        for (let index = 1; index <= 100; index++) {
          rawLines.push(`+const line${index} = ${index};`);
        }
        const parsed = parseUnifiedDiff(rawLines);
        const collapsed = sliceParsedDiff(parsed, 12);
        const staleShown = { from: 64, to: 128 };

        assert.equal(effectiveShownLines(staleShown, collapsed.lines.length), undefined);
        assert.equal(effectiveShownLines({ from: 12, to: 64 }, collapsed.lines.length), undefined);
        assert.deepEqual(effectiveShownLines({ from: 0, to: 64 }, collapsed.lines.length), {
          from: 0,
          to: 64,
        });
        assert.deepEqual(effectiveShownLines(staleShown, parsed.lines.length), staleShown);

        const effective = effectiveShownLines(staleShown, collapsed.lines.length);
        assert.equal(sideShown(collapsed, "oldIndex", effective), undefined);
        assert.equal(sideShown(collapsed, "newIndex", effective), undefined);

        const empty = { from: 0, lines: [] };
        const newColors = {
          from: 0,
          lines: collapsed.newText.split("\n").map((text) => [{ content: text }]),
        };
        const merged = mergeDiffColors(collapsed, empty, newColors, staleShown);
        assert.equal(merged.from, 0);
        assert.equal(merged.lines.length, 12);
        assert.deepEqual(merged.lines[0], [{ content: "@@ -1,100 +1,100 @@" }]);
        assert.deepEqual(merged.lines[1], [{ content: "const line1 = 1;" }]);

        const small = parseUnifiedDiff([
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "\\ No newline at end of file",
        ]);
        const smallMerged = mergeDiffColors(
          small,
          { from: 0, lines: [[{ content: "before" }]] },
          { from: 0, lines: [[{ content: "after" }]] },
          undefined,
        );
        assert.deepEqual(smallMerged.lines, [
          [{ content: "@@ -1 +1 @@" }],
          [{ content: "before" }],
          [{ content: "after" }],
          [{ content: "\\ No newline at end of file" }],
        ]);
        assert.deepEqual(mergeDiffColors(small, empty, empty, undefined), empty);
        assert.deepEqual(mergeDiffColors(small, empty, empty, { from: 1, to: 2 }), empty);
      },
    );

    await t.test("diff links subscribe once per file and empty sides skip highlighting", () => {
      const path = "/ws/a.ts";
      const render = (diff: string, preview = false) =>
        renderTraced(
          cards,
          makeToolCall(
            "apply_patch",
            {},
            {
              details: {
                preview,
                files: [{ path, operation: "patch", status: "applied", preview, diff }],
              },
            },
          ),
        );

      const short = render("@@ -0,0 +7,1 @@\n+a");
      assert.match(short.markup, /data-apply-edits-line="7"/u);
      assert.deepEqual(short.links, [path, path]);

      const longer = render("@@ -0,0 +7,3 @@\n+a\n+b\n+c");
      assert.match(longer.markup, /data-apply-edits-line="9"/u);
      assert.deepEqual(longer.links, [path, path]);
      assert.deepEqual(longer.colors, [
        { text: "", language: undefined },
        { text: "a\nb\nc", language: "typescript" },
      ]);

      const preview = render("@@ -7,1 +0,0 @@\n-", true);
      assert.doesNotMatch(preview.markup, /data-apply-edits-line=/u);
      assert.deepEqual(preview.links, [path]);
      assert.deepEqual(preview.colors, [
        { text: "", language: "typescript" },
        { text: "", language: undefined },
      ]);
    });

    await t.test(
      "requested patch updates omit line numbers while requested creates number lines",
      () => {
        const markup = renderCardDetail(
          cards,
          makeToolCall("apply_patch", {
            input: [
              "*** Begin Patch",
              "*** Update File: existing.ts",
              "@@ -10,4 +20,5 @@",
              "-before",
              "+after",
              "*** Add File: new.ts",
              "+created",
              "*** End Patch",
            ].join("\n"),
          }),
        );
        assert.match(markup, /class="gutter">-<\/span><span class="diffCode">before/u);
        assert.match(markup, /class="gutter">\+<\/span><span class="diffCode">after/u);
        assert.match(markup, /class="gutter">\+1<\/span><span class="diffCode">created/u);
      },
    );

    await t.test(
      "header-only renames omit diff snippets and deleted or zero lines cannot link",
      () => {
        const rename = {
          path: "/ws/old.ts",
          moveTo: "/ws/new.ts",
          operation: "move",
          status: "applied",
          diff: "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
        };
        const removed = {
          path: "/ws/deleted.ts",
          operation: "delete",
          status: "applied",
          diff: "@@ -1,2 +1,1 @@\n-removed\n retained context\n",
        };

        const renamed = renderCardDetail(
          cards,
          makeToolCall("apply_patch", {}, { details: { files: [rename] } }),
        );
        assert.match(renamed, /Moved/u);
        assert.doesNotMatch(renamed, /data-language="diff"|>Changes</u);

        const batch = renderTraced(
          cards,
          makeToolCall("apply_patch", {}, { details: { files: [rename, removed] } }),
        );
        assert.equal([...batch.markup.matchAll(/data-language="diff"/gu)].length, 1);
        assert.match(batch.markup, /retained context/u);
        assert.doesNotMatch(batch.markup, /data-apply-edits-line=/u);
        assert.deepEqual(batch.links, [rename.moveTo]);

        const zero = renderCardDetail(
          cards,
          makeToolCall(
            "apply_patch",
            {},
            {
              details: {
                files: [
                  {
                    path: rename.moveTo,
                    operation: "patch",
                    status: "applied",
                    diff: "@@ -0,0 +0,2 @@\n+zero\n+one",
                  },
                ],
              },
            },
          ),
        );
        assert.match(zero, /<span class="gutter">\+0<\/span><span class="diffCode">zero/u);
        assert.doesNotMatch(zero, /data-apply-edits-line="0"/u);
        assert.match(zero, /data-apply-edits-line="1"/u);
      },
    );

    await t.test(
      "error-only receipts render recovered requested files with authoritative preview flag",
      () => {
        const files = [{ path: "new.ts", content: "Requested content" }];
        const details = {
          preview: false,
          modifiedFiles: ["/ws/already.ts"],
          files: [],
          error: "Write could not finish",
        };
        const committed = renderCardDetail(
          cards,
          makeToolCall("write_files", { files, preview: true }, { status: "error", details }),
        );
        assert.match(committed, /Write could not finish/u);
        assert.match(committed, /Requested content/u);
        assert.match(committed, /Create requested/u);
        assert.doesNotMatch(committed, /Read-only preview/u);

        const preview = renderCardDetail(
          cards,
          makeToolCall(
            "write_files",
            { files },
            { status: "error", details: { ...details, preview: true } },
          ),
        );
        assert.match(preview, /Would create/u);
      },
    );

    await t.test(
      "code and diff toggles control distinct snippets and preserve mixed line endings",
      () => {
        const text = Array.from(
          { length: 13 },
          (_, index) => `err-${index + 1}${index === 5 ? "\r\n" : "\r"}`,
        ).join("");
        const diff = [
          "@@ -0,0 +1,13 @@",
          ...Array.from({ length: 13 }, (_, index) => `+added-${index + 1}`),
        ].join("\n");
        const markup = renderCardDetail(
          cards,
          makeToolCall(
            "apply_patch",
            {},
            {
              status: "error",
              details: { error: text, files: [{ path: "/ws/a.ts", status: "failed", diff }] },
            },
          ),
        );
        const controlled = [
          ...markup.matchAll(/aria-controls="([^"]+)" aria-expanded="false"/gu),
        ].map((match) => match[1]);
        const snippets = [...markup.matchAll(/ id="([^"]+)" data-code-snippet/gu)].map(
          (match) => match[1],
        );
        assert.equal(controlled.length, 2);
        assert.equal(new Set(controlled).size, 2);
        assert.deepEqual(controlled, snippets);
        assert.match(markup, /Show all 13 lines/u);
        assert.match(markup, /Show all 14 lines/u);
        const visible = [...markup.matchAll(/<code\b[^>]*>(.*?)<\/code>/gsu)]
          .map((match) => match[1])
          .join("\n");
        assert.match(visible, /err-12/u);
        assert.doesNotMatch(visible, /err-13|added-12/u);
        assert.ok(markup.includes(`data-elanor-copy-value="${text}"`));
        assert.ok(markup.includes(`data-elanor-copy-value="${diff}"`));
      },
    );

    await t.test(
      "card sections wire unique accessible names and render duplicate warnings and paths",
      () => {
        const markup = renderCardDetail(
          cards,
          makeToolCall(
            "apply_patch",
            {},
            {
              status: "error",
              details: {
                error: "First failure",
                files: [
                  {
                    path: "/ws/dup.ts",
                    operation: "patch",
                    status: "applied",
                    diff: "@@ -1,1 +1,1 @@\n-old\n+new",
                    warnings: ["Repeated warning", "Repeated warning"],
                  },
                  {
                    path: "/ws/dup.ts",
                    operation: "patch",
                    status: "failed",
                    diff: "@@ -2,1 +2,1 @@\n-a\n+b",
                  },
                ],
              },
            },
          ),
        );
        const sectionLabels = [...markup.matchAll(/<section[^>]*aria-labelledby="([^"]+)"/gu)].map(
          (match) => match[1],
        );
        assert.equal(sectionLabels.length, 3);
        assert.equal(new Set(sectionLabels).size, 3);
        for (const labelId of sectionLabels) {
          assert.ok(labelId !== undefined && markup.includes(`id="${labelId}"`));
        }
        assert.equal([...markup.matchAll(/<li>Repeated warning<\/li>/gu)].length, 2);
        assert.equal([...markup.matchAll(/data-apply-edits-file="\/ws\/dup\.ts"/gu)].length, 2);
      },
    );
  },
);
