import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { parseMetrics } from "../scripts/eval/metrics.ts";
import { start, stream } from "./eval-ab-support.ts";

function shellFallbacks(command: string): number {
  return parseMetrics(stream(start("shell", "bash", { command }))).bashEditFallbacks;
}

nodeTest("Pi NDJSON detects shell mutation fallbacks and excludes ordinary checks", () => {
  const commands = [
    "sed -i '' 's/old/new/g' src/index.ts",
    "perl -pi -e 's/old/new/g' src/index.ts",
    'python3 -c \'from pathlib import Path; Path("src/index.ts").write_text("new")\'',
    'node -e \'require("node:fs").writeFileSync("src/index.ts", "new")\'',
    "cat > src/index.ts <<'EOF'\nexport {};\nEOF",
    "mv src/index.ts src/other.ts && cp src/other.ts src/index.ts",
    "rm src/other.ts",
    "sed -n '1,30p' src/index.ts",
    "node --test",
  ];
  const metrics = parseMetrics(
    stream(...commands.map((command, index) => start(String(index), "bash", { command }))),
  );
  assert.equal(metrics.bashEditFallbacks, 7);
  assert.deepEqual(metrics.toolBreakdown, { bash: 9 });
});

nodeTest("shell comments, quoting, and segment boundaries isolate real edit commands", () => {
  for (const [command, expected] of [
    ["# Let's remove old file\nrm src/a.ts", 1],
    ["# Don't break formatting\nsed -i 's/a/b/' src/a.ts", 1],
    ["echo hi; # pretend to run; rm src/a.ts", 0],
    ["echo hi # pretend to write > src/a.ts", 0],
    ["echo hi |# rm src/a.ts", 0],
    ["echo hi # comment \\\nrm src/a.ts", 1],
    ['echo "#" > src/a.ts', 1],
    ["echo hi#there > src/a.ts", 1],
    ["echo hi\\ #there > src/a.ts", 1],
    ['node --test && grep "writeFileSync(" src/fs.ts', 0],
    ['node --test || grep "write_text(" src/fs.ts', 0],
    ['node --test; grep "write_text(" src/fs.ts', 0],
    ['node --test | grep "write_text(" src/fs.ts', 0],
    ['echo "a; rm src/a.ts"', 0],
    ['echo "a; tee src/a.ts"', 0],
    ['echo "a; cat <<EOF > a"', 0],
    ['echo "a; node -e writeFileSync("', 0],
    ["echo a\\; rm src/a.ts", 0],
    ["echo hi \\> src/a.ts", 0],
    ['echo "a\\" ; b" > src/a.ts', 1],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("in-place flags, cat here-strings, and redirections distinguish real writes", () => {
  for (const [command, expected] of [
    ["sed -Ei '' 's/a/b/' src/a.ts", 1],
    ["sed -HEi '' 's/a/b/' src/a.ts", 1],
    ["sed -i.bak 's/a/b/' src/a.ts", 1],
    ["perl -Wpi -e 's/a/b/' src/a.ts", 1],
    ["perl -Ilib -e 'print 1'", 0],
    ["cat <<< 'hello' > src/a.ts", 1],
    ["cat 0<<< 'hello' >| src/a.ts", 1],
    ["cat <<< 'hello' > /dev/null", 0],
    ["cat <<< 'hello' | node -e 'console.log(2 > 1)'", 0],
    ["cat <<'EOF' > /dev/null\nhello\nEOF", 0],
    ["cat <<'EOF' | node -e 'console.log(2 > 1)'\nhello\nEOF", 0],
    ["cat <<'EOF' >| src/a.ts\nhello\nEOF", 1],
    ["printf 'new' > src/a.ts", 1],
    ["echo hi >> src/a.ts", 1],
    ["echo hi 2>&1 > src/a.ts", 1],
    ["echo hi &> src/a.ts", 1],
    ["echo hi &>> src/a.ts", 1],
    ["echo hi >& src/a.ts", 1],
    ["printf 'new' >&src/a.ts", 1],
    ["echo hi | tee src/a.ts", 1],
    ["echo hi | tee -a src/a.ts", 1],
    ["cmd | tee /dev/null src/a.ts", 1],
    ["tee <<< data src/a.ts", 1],
    ["tee &> src/a.ts", 1],
    ["tee &>> src/a.ts", 1],
    ["tee >& src/a.ts", 1],
    ["echo hi", 0],
    ["echo hi > /dev/null", 0],
    ["echo hi &>> /dev/null", 0],
    ["echo hi >& /dev/null", 0],
    ["printf 'x' > '/dev/null'", 0],
    ["echo hi >&2", 0],
    ["echo hi >& 2", 0],
    ["echo hi >&-", 0],
    ["echo hi 2>&1", 0],
    ["echo hi | tee /dev/null", 0],
    ["echo hi | tee -a /dev/null", 0],
    ["echo hi | tee", 0],
    ["tee <<< data", 0],
    ["tee <<<data", 0],
    ["tee &> /dev/null", 0],
    ["tee >&2", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("heredocs isolate body text and scan only owning runtime or stdin shells", () => {
  for (const [command, expected] of [
    ["cat <<'EOF'\nrm file\nEOF", 0],
    ['cat <<"EOF" # discard the quotes below\nrm file\nEOF\nprintf hi', 0],
    ["cat <<-EOF\n\trm file\n\tEOF", 0],
    ["cat <<E\\OF\nrm file\nEOF\nprintf hi", 0],
    ["cat <<A; cat <<'B'\nrm file\nA\nrm another\nB", 0],
    ["cat <<EOF\ntext > src/a.ts\nEOF", 0],
    ["cat <<EOF\ntext\nEOF\nrm file", 1],
    ["cat <<'END DOC'\ntext\nEND DOC\nrm file", 1],
    ['cat <<"EOF"\ntext\nEOF\nrm file', 1],
    ["cat <<E\\OF\ntext\nEOF\nrm file", 1],
    ["cat <<-EOF\ntext\n\tEOF\nrm file", 1],
    ['echo "literal <<EOF"\nrm file', 1],
    ["python3 <<'PY'\nopen('out', 'w').write('x')\nPY", 1],
    ["python3 <<-PY\n\topen('out', 'w').write('x')\n\tPY", 1],
    ["python3 <<'PY' && printf ok\nopen('out', 'w').write('x')\nPY", 1],
    ["cat <<A | python3 <<'PY'\nrm file\nA\nopen('out', 'w').write('x')\nPY", 1],
    ["cat <<'EOF' | python3 -c 'print(1)'\nopen('out', 'w').write('x')\nEOF", 0],
    ["python3 <<PY; cat <<EOF\nprint('hi')\nPY\nopen('out', 'w').write('x')\nEOF", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("stdin shells honor nested heredocs, noexec flags, and nesting depth bounds", () => {
  for (const [command, expected] of [
    ["bash -s <<'SH'\nrm file\nSH", 1],
    ["sh <<'SH'\nrm file\nSH", 1],
    ["zsh <<'SH'\nrm file\nSH", 1],
    ["dash -s <<'SH'\nrm file\nSH", 1],
    ["ksh <<'SH'\nrm file\nSH", 1],
    ["bash -es -- arg 0<<'SH'\nrm file\nSH", 1],
    ["bash <<'OUTER'\nsh <<'INNER'\nrm file\nINNER\nOUTER", 1],
    ["bash <<-SH\n\tcat <<DOC\n\trm input\n\tDOC\n\trm file\n\tSH", 1],
    ["bash -c 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash -xc 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash '-c' 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash <<'SH' ./script.sh\nrm file\nSH", 0],
    ["bash 3<<'SH'\nrm file\nSH", 0],
    ["bash <<'SH' </dev/null\nrm file\nSH", 0],
    ["bash <<'FIRST' <<'LAST'\nrm file\nFIRST\nprintf hi\nLAST", 0],
    ["bash <<'SH'\ncat <<'DOC'\nrm input\nDOC\nSH", 0],
    ["bash -n <<'SH'\nrm file\nSH", 0],
    ["bash -n +n <<'SH'\nrm file\nSH", 1],
    ["bash -en <<'SH'\nrm file\nSH", 0],
    ["bash -s -en -- arg <<'SH'\nrm file\nSH", 0],
    ["bash -o noexec <<'SH'\nrm file\nSH", 0],
    ["bash -eo noexec <<'SH'\nrm file\nSH", 0],
    ["zsh --noexec <<'SH'\nrm file\nSH", 0],
    ["bash -n +o noexec <<'SH'\nrm file\nSH", 1],
    ["bash -o noexec +n <<'SH'\nrm file\nSH", 1],
    ["bash -n -o pipefail <<'SH'\nrm file\nSH", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }

  let nested = "rm file";
  for (let index = 0; index < 128; index++) {
    nested = `bash <<'SH${index}'\n${nested}\nSH${index}`;
  }
  assert.equal(shellFallbacks(nested), 0);
});
