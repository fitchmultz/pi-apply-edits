# Quality coverage

The [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md) defines the lint, compiler, formatting, exception, and verification requirements. The [local Appendix B](docs/quality-qualification.md) records this repository's adoption and exceptions.

## Acceptance

Use Node 24.22.3 through 24.x or Node 26.13.1 or later, Git, and the npm version in `package.json`. The same Node requirements apply to the extension runtime. The published Oxlint, tsrs, and Oxfmt packages run directly from the locked dependency tree.

```sh
npm ci
npm run lint:agent
npm run lint:fix
npm run format
npm run check:compat
```

`npm run check:compat` runs these independent gates through `scripts/check.ts`:

| Gate                                          | Owner                        |
| --------------------------------------------- | ---------------------------- |
| Policy and coverage                           | `scripts/check-policy.ts`    |
| Full semantic lint                            | `oxlint --deny-warnings .`   |
| Supported-file formatting                     | `oxfmt --check .`            |
| Main compiler project                         | `tsc --noEmit`               |
| Behavior and repository-owned quality tooling | `node --test test/*.test.ts` |
| Distribution inventory                        | `npm pack --dry-run`         |

Every gate runs even when an earlier independent gate fails. Any failed gate makes the aggregate fail. The package uses native TypeScript, with no separate transpilation build or generated application source.

CI runs the contract on the declared and latest official Pi releases on macOS, and on current Fitch Pi on Linux. The host qualifier also loads a fresh Git consumer through the real Pi CLI. Local results do not replace these hosted checks.

## Maintained files

| Files                                 | Lint and formatting                      | Compiler and behavior                            |
| ------------------------------------- | ---------------------------------------- | ------------------------------------------------ |
| `extensions/**/*.ts`, `src/**/*.ts`   | Oxlint and Oxfmt, production profile     | `tsconfig.json`, runtime tests                   |
| `scripts/**/*.ts`, `scripts/**/*.mjs` | Oxlint and Oxfmt, production profile     | `tsconfig.json`, policy and CLI tests            |
| `test/**/*.ts`                        | Oxlint and Oxfmt, test profile           | `tsconfig.json`, Node assertion checks and tests |
| `native/macos-acl.c`                  | macOS C compiler with warnings as errors | Native filesystem tests on Apple Silicon         |
| JSON, Markdown, and YAML              | Oxfmt                                    | Config validation where applicable               |
| `package-lock.json`                   | npm                                      | Clean locked installation                        |
| `test/fixtures/reject-xattr.c`        | Established C fixture style              | Compiled by native Linux metadata tests          |

**Generated binary.** `scripts/build-macos-addon.mjs` compiles `native/macos-acl.c` into `native/darwin-arm64.node`. On Apple Silicon, `test/macos-acl.test.ts` checks the shipped binary's embedded SHA-256 against both input files. CI also runs the direct addon tests against an isolated rebuild.

The policy gate inventories existing tracked and non-ignored untracked source. It compares that inventory with `oxlint --debug=files` and resolves compiler settings and imported-file membership through TypeScript. It rejects unassigned source and literal relative imports or re-exports of test-only support from production. Handwritten declarations must belong to a project that checks them.

`scripts/quality-config.ts` guards acceptance command scope, nested configuration, and formatter exclusions. Native tools apply the root configuration. There is no generated or vendored JavaScript or TypeScript to exempt from maintained-source checks.

## Ownership and exceptions

Editing and filesystem implementations borrow caller data through readonly views. Public named requests, plans, hooks, and receipts retain their mutable contracts, including explicit `undefined` in optional fields. Prepared operations retain the caller's original references. Result adapters detach mutable SDK receipts from internal results and from each other.

The production profile limits modified complexity to 10, nesting to three, parameters to five, and effective file length to 800 lines. Tests have a six-parameter limit and no file-length limit. `QX-003` allows enumerated exhaustive variant assertions. Optional branches do not qualify merely because another assertion runs first.

The [exception record](docs/quality-qualification.md#appendix-b-quality-exceptions) describes the comparison, evidence, and remaining protection. `scripts/quality-exceptions.json` binds each directive to its file, rule, ID, enclosing operation, and duplication bound. Native unused-disable checks remain active. Strings and documentation examples are not directives. Described negative compiler expectations belong only in dedicated type tests.

## Additional checks

- The native `node` plugin applies the correctness, suspicious, and performance categories to Node-specific APIs.
- `node-test/expect-assertions` checks that each passing test path owns an assertion. `node-test/no-conditional-assertions` catches assertions that can be skipped. `node-test/valid-exceptions` checks that an authorized variant directive still covers its assertions. The rules account for local callbacks, known wrappers, and failures hidden by Promise handling.
- Compiler options `noUnusedLocals` and `noUnusedParameters` reject unused TypeScript bindings. The policy gate guards checked project membership, profile boundaries, directive authorization, and acceptance commands.

## Tool limits

The readonly-parameter rule is off under the standard. Readonly views, private-member checks, and direct parameter mutation checks remain. `import/no-cycle` checks static repository-owned imports, including type imports. It does not check dynamic imports or external packages.

The test registration allowance matches declaration origin and local import name. Calling imported `nodeTest` inside a running test can create a subtest without a floating-Promise finding. Use the test context's methods there. The assertion plugin uses conservative native scope and code-path facts. It does not prove arbitrary getters, repeated calls, or effects stable. Save a discriminator before asserting and branching on it.

The Oxc editor extension inherits project-aware lint and unused-directive checks from `.oxlintrc.json`. Use the TypeScript language service for compiler diagnostics. The full acceptance command runs all six gates.
