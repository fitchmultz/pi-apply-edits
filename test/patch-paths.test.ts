import assert from "node:assert/strict";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { resolveInputPath } from "../src/apply-edits.ts";
import {
  bindPatchPaths,
  displayRelativePath,
  isWindowsPathStyle,
  parsePatch,
  readPatch,
  resolvePatchPath,
  windowsRootLength,
} from "../src/patch/parser.ts";
import { wrapPatch } from "./patch-support.ts";

nodeTest("binds original UTF-16 header spans only, expanding leading ~/", () => {
  const paths = [
    "🙂 @ ~ file\u00a0 ",
    "~/expanded",
    "./~/literal",
    "@name",
    "file://literal",
    "  ",
    resolve("/tmp", "absolute") + "/../kept  ",
  ];
  const input =
    "*** Begin Patch\r\n" +
    paths
      .map((path, index) =>
        index % 2 === 0
          ? `*** Add File: ${path}\r\n+*** Update File: body path\r\n+@ ~ \u2009text  \r\n`
          : `*** Update File: ${path}\r\n*** Move to: move ${index} \r\n@@\r\n-old\r\n+new\r\n`,
      )
      .join("") +
    "*** End Patch\r\n";
  const parsed = parsePatch(input);
  for (const span of parsed.paths) {
    assert.equal(input.slice(span.start, span.end), span.path);
  }
  const cwd = resolve("/tmp", "literal-cwd");
  const bound = bindPatchPaths(input, cwd, resolveInputPath);
  const rebound = parsePatch(bound);
  assert.deepEqual(readPatch(bound), rebound);
  assert.deepEqual(readPatch(input), parsed);
  const home = homedir();
  const homePrefix = home.endsWith("/") ? home : `${home}/`;
  assert.deepEqual(
    rebound.paths.map((span) => span.path),
    parsed.paths.map((span) => {
      if (span.path.startsWith("~/")) {
        return `${homePrefix}${span.path.slice(2)}`;
      }
      return isAbsolute(span.path) ? span.path : `${cwd}/${span.path}`;
    }),
  );
  const withoutPaths = (text: string) => {
    const spans = parsePatch(text).paths;
    let body = text;
    for (const span of spans.toReversed()) {
      body = body.slice(0, span.start) + "<PATH>" + body.slice(span.end);
    }
    return body;
  };
  assert.equal(withoutPaths(bound), withoutPaths(input));
  assert.equal(bindPatchPaths(bound, resolve("/elsewhere")), bound);
  assert.equal(
    bindPatchPaths(wrapPatch("*** Add File: note\n+content"), "\\\\server/share\\work"),
    wrapPatch("*** Add File: \\\\server/share\\work\\note\n+content"),
  );
});

nodeTest("invalid working directories neither parse nor replace the cached patch view", () => {
  const current = wrapPatch("*** Add File: current");
  const other = wrapPatch("*** Add File: other");
  const view = readPatch(current);
  assert.throws(() => bindPatchPaths(other, "relative"), /cwd must be absolute/);
  assert.equal(readPatch(current), view);
  assert.throws(() => bindPatchPaths("malformed", "/bad\0"), /cwd cannot contain NUL bytes/);
});

nodeTest("binding validates every resolver result before caching a patch", () => {
  const cwd = resolve("/tmp", "bind");
  const input = wrapPatch("*** Update File: source\n*** Move to: destination");
  for (const [invalid, expected] of [
    ["a\0b", /Patch path cannot contain NUL bytes/],
    ["\ud800", /Patch path must contain valid Unicode text/],
    ["\udc00", /Patch path must contain valid Unicode text/],
    ["", /Patch path must be non-empty/],
    ["a\nb", /Patch path contains a line break/],
  ] as const) {
    assert.throws(
      () => bindPatchPaths(input, cwd, (path) => (path === "destination" ? invalid : path)),
      expected,
    );
  }
  const nonStringResolver = new Proxy((path: string) => path, { apply: () => false });
  assert.throws(() => bindPatchPaths(input, cwd, nonStringResolver), /Patch path must be a string/);
  const url = pathToFileURL(join(cwd, "a\0b")).href;
  assert.throws(
    () => bindPatchPaths(wrapPatch(`*** Delete File: ${url}`), cwd, resolveInputPath),
    /Patch path cannot contain NUL bytes/,
  );
  assert.deepEqual(readPatch(input), parsePatch(input));
});

nodeTest(
  "repeated raw paths bind positionally even when the resolver returns different paths",
  () => {
    const input = wrapPatch(
      "*** Update File: same\n*** Move to: same\n@@\n-old\n+new\n*** Delete File: same\n*** Add File: same\n+x",
    );
    const destinations = ["/first 🧭", "same", "/third", "/first 🧭"];
    const bound = bindPatchPaths(input, "/workspace", () => destinations.shift() ?? assert.fail());
    assert.equal(
      bound,
      wrapPatch(
        "*** Update File: /first 🧭\n*** Move to: same\n@@\n-old\n+new\n*** Delete File: /third\n*** Add File: /first 🧭\n+x",
      ),
    );
    assert.deepEqual(readPatch(bound), parsePatch(bound));
  },
);

nodeTest("binding relative patch paths rejects line breaks in the working directory", () => {
  const input = wrapPatch("*** Add File: rel\n+content");
  const absolute = wrapPatch(`*** Delete File: ${resolve("/tmp", "existing")}`);
  for (const ending of ["\n", "\r"]) {
    const cwd = `${resolve("/tmp", "safe")}${ending}*** Delete File: ${resolve("/tmp", "important")}`;
    assert.throws(() => bindPatchPaths(input, cwd), /line break/);
    assert.equal(bindPatchPaths(absolute, cwd), absolute);
  }
});

nodeTest(
  "Windows root detection distinguishes complete UNC/device roots from incomplete and drive-relative paths",
  () => {
    for (const path of ["\\\\?\\UNC\\", "\\\\?\\UNC\\server", "//?/UNC/server", "\\\\?\\C:"]) {
      assert.equal(windowsRootLength(path), 1, path);
      assert.equal(isWindowsPathStyle(path), false, path);
    }
    const drive = "\\\\?\\C:\\";
    assert.equal(windowsRootLength(`${drive}work`), drive.length);
    assert.equal(isWindowsPathStyle(`${drive}work`), true);

    for (const [root, end] of [
      ["\\\\?\\UNC\\server\\share", "\\"],
      ["//?/uNc/server/share", "/"],
      ["\\\\?\\uNc/server\\share", "/"],
      ["\\\\server\\share", "\\"],
      ["C:", "\\"],
    ] as const) {
      const prefix = root + end;
      assert.equal(windowsRootLength(`${prefix}dir`), prefix.length);
    }
    const share = "\\\\?\\UNC\\server\\share";
    assert.equal(windowsRootLength(share), share.length);

    for (const path of ["C:", "c:child", "D:..\\child"]) {
      assert.equal(resolvePatchPath(path, "C:\\work"), path);
      assert.equal(resolvePatchPath(path, share), path);
      assert.equal(resolvePatchPath(path, "/work"), `/work/${path}`);
    }
    assert.equal(resolvePatchPath("D:\\child", "C:\\work"), "D:\\child");
    assert.equal(resolvePatchPath("child", share), `${share}\\child`);
  },
);

nodeTest(
  "display paths keep roots, UNC shares, device drives, home prefixes, and Unicode case expansion intact",
  () => {
    for (const [path, cwd, windows, expected] of [
      ["/notes", "", false, "/notes"],
      ["C:/notes", "C:", true, "C:/notes"],
      ["C:", "C:/", true, "C:"],
      ["C:/", "C:\\\\", true, "."],
      ["/work", "/work///", false, "."],
      ["/work///", "/work/", false, "."],
      ["c:\\Work", "C:/work\\\\", true, "."],
      ["\\\\SERVER\\share", "\\\\server\\Share\\", true, "."],
      ["//SERVER/SHARE/Work", "\\\\server\\share\\work\\", true, "."],
      ["//host/share", "/", false, "//host/share"],
      ["//", "/", false, "//"],
      ["//foo", "//", false, "foo"],
      ["//", "//", false, "."],
      ["/foo", "//", false, "/foo"],
      ["\\foo", "\\\\", true, "\\foo"],
      ["\\", "\\\\", true, "\\"],
      ["/foo", "///", false, "foo"],
      ["/", "/", false, "."],
      ["/workbench/a", "/work", false, "/workbench/a"],
      ["/work///notes", "/work//", false, "notes"],
      ["/work///~/notes", "/work", false, "./~/notes"],
      ["/work///~\\notes", "/work", false, "~\\notes"],
      ["C:/work/\\\\~\\notes", "c:\\work", true, ".\\~\\notes"],
      ["C:/work/\\\\~/notes", "c:\\work", true, "./~/notes"],
      // Case-expanding Unicode prefixes preserve raw separator offsets.
      ["C:\\İ\\Child", "c:/i\u0307", true, "Child"],
      ["C:\\i\u0307\\Child", "c:/İ", true, "Child"],
      ["C:\\i\u0307", "c:/İ", true, "."],
      ["C:\\İnew\\Child", "c:/i\u0307", true, "C:\\İnew\\Child"],
      ["\\\\srv\\İ\\Child", "//srv/i\u0307", true, "Child"],
    ] as const) {
      assert.equal(
        displayRelativePath(path, cwd, windows),
        expected,
        JSON.stringify({ path, cwd }),
      );
    }

    // Partial UNC roots leave the volume path intact.
    for (const [path, roots] of [
      ["\\\\server\\share\\file", ["\\", "\\\\", "\\\\server", "//server/"]],
      ["\\\\?\\UNC\\server\\share\\file", ["\\", "\\\\?", "\\\\?\\UNC", "\\\\?\\UNC\\server"]],
    ] as const) {
      for (const root of roots) {
        assert.equal(displayRelativePath(path, root, true), path, root);
      }
      assert.equal(displayRelativePath(path, path.slice(0, -5), true), "file");
    }

    // Device drives remain distinct from their root directories.
    for (const [drive, separator] of [
      ["\\\\?\\C:", "\\"],
      ["//?/C:", "/"],
      ["\\\\.\\C:", "\\"],
      ["//./C:", "/"],
    ] as const) {
      const root = drive + separator;
      const child = `${root}file`;
      assert.deepEqual(
        [
          displayRelativePath(drive, root, true),
          displayRelativePath(child, drive, true),
          displayRelativePath(child, root, true),
          displayRelativePath(root, root + separator, true),
        ],
        [drive, child, "file", "."],
      );
    }
    assert.equal(displayRelativePath("\\\\?\\C:", "\\\\?\\C:\\"), "\\\\?\\C:");
  },
);
