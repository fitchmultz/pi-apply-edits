import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { applied, diagnosticFile, failed } from "./diagnostic-support.ts";

nodeTest(
  "patch diagnostics distinguish a sampled suggestion from an exhaustive search and keep compact sampled blocks contiguous",
  async (t) => {
    const actual = Array.from({ length: 10 }, (_, i) => `config setting α ${i}`);
    const file = await diagnosticFile(
      t,
      "unrelated filler\n".repeat(14_000) + actual.join("\n") + "\n",
    );
    const requested = actual
      .map((line) => "-" + line)
      .join("\n")
      .replace("setting α 6", "setting α six");
    const error = failed(await file.patch(`@@\n${requested}\n+changed`));
    assert.match(error, /Sampled search \(not exhaustive\)/);
    assert.match(error, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.match(error, /config setting α 6/);
    assert.doesNotMatch(error, /Preceding lines|Following lines|Showing lines/);

    // Even below the 90% expansion threshold, compact sampled suggestions stay intact.
    const looser = actual
      .map((line, i) => `-${i % 3 === 0 ? line.replace("config", "option") : line}`)
      .join("\n");
    const looserError = failed(await file.patch(`@@\n${looser}\n+changed`));
    assert.match(looserError, /Sampled search \(not exhaustive\)/);
    assert.match(looserError, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.doesNotMatch(looserError, /Preceding lines|Following lines|Showing lines/);
  },
);

nodeTest(
  "ASCII sliding similarity stays exhaustive and fallback clears sampled when every start fits budget",
  async (t) => {
    const actual = Array.from({ length: 10 }, (_, i) => `config setting ${i}`);
    const file = await diagnosticFile(
      t,
      "unrelated filler\n".repeat(14_000) + actual.join("\n") + "\n",
    );
    const requested = actual
      .map((line) => "-" + line)
      .join("\n")
      .replace("setting 6", "setting six");
    const error = failed(await file.patch(`@@\n${requested}\n+changed`));
    assert.doesNotMatch(error, /Sampled search \(not exhaustive\)/);
    assert.match(error, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.match(error, /config setting 6/);

    const shortBlock = Array.from({ length: 14 }, (_, i) => `item α ${i + 1}`);
    const pattern = Array.from({ length: 10 }, (_, i) => `item α ${i + 5}!`);
    for (const [filler, sampled] of [
      [1, false],
      [5, true],
    ] as const) {
      const lines = [
        ...Array<string>(filler).fill("x".repeat(250_000)),
        ...shortBlock.slice(filler - 1),
      ];
      const closest = closestPatchWindow(lines, pattern, {
        start: 0,
        scopedChars: lines.join("\n").length,
      });
      assert.equal(closest?.start, 5);
      assert.equal(closest.sampled, sampled);
    }
  },
);

nodeTest(
  "blank-only delete and context chunks disambiguate earlier repeated lines without empty-addition retries",
  async (t) => {
    const deleted = await diagnosticFile(t, "X\n\nX\n");
    applied(await deleted.patch("@@\n-X\n+A\n@@\n-"));
    assert.equal(await deleted.read(), "A\nX\n");

    const contextOnly = await diagnosticFile(t, "X\n\nX\n");
    applied(await contextOnly.patch("@@\n-X\n+A\n@@\n "));
    assert.equal(await contextOnly.read(), "A\n\nX\n");

    // Replacing a blank line with an addition still allows EOF newline retry, keeping chunk 1 ambiguous.
    const replacement = await diagnosticFile(t, "X\n\nX\n");
    const error = failed(await replacement.patch("@@\n-X\n+A\n@@\n-\n+Z"));
    assert.match(error, /Ambiguous context in chunk 1: matches at lines 1, 3/);
  },
);

nodeTest(
  "numeric anchor parsing and unique-anchor selection never strip or misclassify U+FEFF as whitespace",
  async (t) => {
    const interior = await diagnosticFile(t, "other\n\uFEFFtarget\nold\n");
    applied(await interior.patch("@@ -1,2 +1,2 @@ \uFEFFtarget\n-old\n+new"));
    assert.equal(await interior.read(), "other\n\uFEFFtarget\nnew\n");

    const plain = await diagnosticFile(t, "target\nold\n");
    assert.match(
      failed(await plain.patch("@@ -1,2 +1,2 @@ \uFEFFtarget\n-old\n+new")),
      /Could not find anchor in chunk 1/,
    );
    assert.match(
      failed(await plain.patch("@@ -1,2 +1,2 @@ \uFEFF\n-old\n+new")),
      /Could not find anchor in chunk 1/,
    );

    const bomAnchor = await diagnosticFile(t, "head\n}\n\uFEFF-1,2 +1,2 @@\n}\n");
    const error = failed(await bomAnchor.patch("@@\n-}\n+};"));
    const suggested = error.match(/^@@ .+$/m)?.[0];
    assert.equal(suggested, "@@ \uFEFF-1,2 +1,2 @@");
    applied(await bomAnchor.patch(`${suggested}\n-}\n+};`));
    assert.equal(await bomAnchor.read(), "head\n}\n\uFEFF-1,2 +1,2 @@\n};\n");
  },
);

nodeTest(
  "BOM-marked line 1 does not hide later differences in EOF or long non-EOF misses, while no-BOM files still report line 1",
  async (t) => {
    const eofLines = Array.from({ length: 20 }, (_, i) => `const step${i + 1} = load(${i + 1});`);
    const eofBody =
      "@@\n" +
      eofLines
        .map((line, i) => {
          const prefix = i === 0 ? "\uFEFF" : "";
          const text = i === 14 ? line.replace("load", "read") : line;
          return `-${prefix}${text}`;
        })
        .join("\n") +
      "\n+updated\n*** End of File";

    const bomEof = await diagnosticFile(t, "\uFEFF" + eofLines.join("\n") + "\n");
    const bomEofError = failed(await bomEof.patch(eofBody));
    assert.match(bomEofError, /First difference at line 15\./);
    assert.match(bomEofError, /const step15 = load\(15\);/);

    const noBomEof = await diagnosticFile(t, eofLines.join("\n") + "\n");
    const noBomEofError = failed(await noBomEof.patch(eofBody));
    assert.match(noBomEofError, /First difference at line 1\./);

    const longLines = Array.from({ length: 25 }, (_, i) => `const value${i + 1} = load(${i + 1});`);
    const longBody =
      "@@\n" +
      longLines
        .map((line, i) => {
          const prefix = i === 0 ? "\uFEFF" : "";
          const text = i === 14 ? line.replace("load", "read") : line;
          return `-${prefix}${text}`;
        })
        .join("\n") +
      "\n+updated";

    const bomLong = await diagnosticFile(t, "\uFEFF" + longLines.join("\n") + "\n");
    const bomLongError = failed(await bomLong.patch(longBody));
    assert.match(bomLongError, /First difference at line 15\./);
    assert.match(bomLongError, /const value15 = load\(15\);/);

    const noBomLong = await diagnosticFile(t, longLines.join("\n") + "\n");
    const noBomLongError = failed(await noBomLong.patch(longBody));
    assert.match(noBomLongError, /First difference at line 1\./);

    // Double-BOM content files with trailing whitespace keep the content BOM intact.
    const doubleBomLines = [
      "\uFEFFabc  ",
      ...Array.from({ length: 24 }, (_, i) => `const value${i + 2} = load(${i + 2});`),
    ];
    const doubleBom = await diagnosticFile(t, "\uFEFF" + doubleBomLines.join("\n") + "\n");
    for (const firstLine of ["\uFEFFabc", "\uFEFF\uFEFFabc"]) {
      const patchBody =
        "@@\n" +
        doubleBomLines
          .map((line, i) => {
            if (i === 0) {
              return `-${firstLine}`;
            }
            return `-${i === 14 ? line.replace("load", "read") : line}`;
          })
          .join("\n") +
        "\n+updated";
      const nonEofError = failed(await doubleBom.patch(patchBody));
      assert.match(nonEofError, /First difference at line 15\./);
      assert.match(nonEofError, /const value15 = load\(15\);/);

      const eofError = failed(await doubleBom.patch(`${patchBody}\n*** End of File`));
      assert.match(eofError, /First difference at line 15\./);
      assert.match(eofError, /const value15 = load\(15\);/);
    }

    // BOM-prefixed ASCII pattern normalizes its boundary BOM before scoring and stays exhaustive.
    const bomAsciiActual = Array.from({ length: 10 }, (_, i) => `config setting ${i}`);
    const bomAsciiFile = await diagnosticFile(
      t,
      "\uFEFF" + bomAsciiActual.join("\n") + "\n" + "unrelated filler\n".repeat(14_000),
    );
    const bomAsciiRequested = bomAsciiActual
      .map((line, i) => `-${i === 0 ? "\uFEFF" : ""}${line}`)
      .join("\n")
      .replace("setting 6", "setting six");
    const bomAsciiError = failed(await bomAsciiFile.patch(`@@\n${bomAsciiRequested}\n+changed`));
    assert.doesNotMatch(bomAsciiError, /Sampled search \(not exhaustive\)/);
    assert.match(bomAsciiError, /Closest match in scope \(lines 1-10, \d+% similar\):/);
    assert.match(bomAsciiError, /config setting 6/);
  },
);

nodeTest(
  "anchor hints inspect the penultimate match block for adjacent whitespace-variant blocks and replay cleanly",
  async (t) => {
    const trailing = await diagnosticFile(t, "alpha  \nbeta   \nalpha \nbeta  \n");
    const trailingError = failed(await trailing.patch("@@\n-alpha\n-beta\n+changed"));
    const trailingAnchor = trailingError.match(/^@@ .+$/m)?.[0];
    assert.equal(trailingAnchor, "@@ beta   ");
    applied(await trailing.patch(`${trailingAnchor}\n-alpha\n-beta\n+changed`));
    assert.equal(await trailing.read(), "alpha  \nbeta   \nchanged\n");

    const indented = await diagnosticFile(t, "  alpha\n  beta\n\talpha\n  beta\n");
    const indentedError = failed(await indented.patch("@@\n-alpha\n-beta\n+changed"));
    const indentedAnchor = indentedError.match(/^@@ .+$/m)?.[0];
    assert.equal(indentedAnchor, "@@   alpha");
    applied(await indented.patch(`${indentedAnchor}\n-alpha\n-beta\n+changed`));
    assert.equal(await indented.read(), "  alpha\n  beta\nchanged\n");
  },
);

nodeTest(
  "closest-match diagnostics use pass-aware line comparison so trailing whitespace on line 1 does not hide a line 15 typo",
  async (t) => {
    const actual = Array.from({ length: 25 }, (_, i) =>
      i === 0 ? "const value1 = load(1);  " : `const value${i + 1} = load(${i + 1});`,
    );
    const requested = actual.map((line, i) => {
      if (i === 0) {
        return "const value1 = load(1);";
      }
      return i === 14 ? line.replace("load", "read") : line;
    });
    const file = await diagnosticFile(t, actual.join("\n") + "\n");
    const error = failed(
      await file.patch(`@@\n${requested.map((line) => `-${line}`).join("\n")}\n+changed`),
    );
    assert.match(error, /First difference at line 15\./);
    assert.match(error, /const value15 = load\(15\);/);
  },
);

nodeTest(
  "a suggested @@ skips repeated lines to find the nearest unique function header",
  async (t) => {
    const body = "  const result = load();\n  return result;\n}\n";
    const first = "function firstHandler() {\n" + body;
    const second = "function secondHandler() {\n" + body;
    const file = await diagnosticFile(t, first + second);
    const error = failed(await file.patch("@@\n-}\n+};"));
    const anchor = error.match(/^@@ .+$/m)?.[0];
    assert.equal(anchor, "@@ function secondHandler() {");
    applied(await file.patch(`${anchor}\n-}\n+};`));
    assert.equal(await file.read(), first + second.replace("}", "};"));
  },
);

nodeTest("a suggested @@ anchor actually resolves a second-chunk closing brace", async (t) => {
  const file = await diagnosticFile(t, "header\nfirst();\n}\nsecond();\n}\n");
  const chunk = "@@\n-header\n+updated\n";
  const error = failed(await file.patch(chunk + "@@\n-}\n+};"));
  assert.match(error, /@@ second\(\);/);
  assert.doesNotMatch(error, /@@ first\(\);/);
  applied(await file.patch(chunk + "@@ second();\n-}\n+};"));
  assert.equal(await file.read(), "updated\nfirst();\n}\nsecond();\n};\n");
});

nodeTest("a repeated literal header gives context and a usable bare @@ retry", async (t) => {
  const file = await diagnosticFile(t, "first\nrepeated\nsecond\nrepeated\n");
  const error = failed(await file.patch("@@ repeated\n+added"));
  assert.match(
    error,
    /Use bare @@ and include the repeated anchor plus a unique adjacent line as chunk context/,
  );
  assert.match(error, /Above line 4 \(line 3\):\nsecond/);
  applied(await file.patch("@@\n second\n repeated\n+added"));
  assert.equal(await file.read(), "first\nrepeated\nsecond\nrepeated\nadded\n");
});
