# @joedeleeuw/antidrift

Host-agnostic Oxlint and ESLint rules for TypeScript, React, boundary decoding, and AI-agent drift prevention.

Every rule is authored against standard `ESTree` + `sourceCode` + `ScopeManager` (`create(context)`), with **zero runtime dependencies**, so the exact same plugin runs natively in both **Oxlint** (`jsPlugins`) and **ESLint v9/v10** (`plugins: { antidrift }`).

## Exports

- `@joedeleeuw/antidrift`: `{ antidriftPlugin, rules, recommendedRules, allRules, presetRules, presetRuleNames, typedRules, astOnlyRules, typedRuleNames, oxlintPreset, astOnlyPreset, createOxlintConfig, eslintPreset, eslintTypedPreset, createEslintConfig }` (default export: `antidriftPlugin`)
- `@joedeleeuw/antidrift/oxlint-plugin` / `@joedeleeuw/antidrift/eslint-plugin`: `antidriftPlugin` (`meta.name: "antidrift"`, `rules`)
- `@joedeleeuw/antidrift/oxlint-config` / `@joedeleeuw/antidrift/preset`: `{ oxlintPreset, astOnlyPreset, createOxlintConfig, recommendedRules, allRules, presetRules, presetRuleNames, typedRules, astOnlyRules, typedRuleNames }`
- `@joedeleeuw/antidrift/eslint-config`: `{ eslintPreset, eslintTypedPreset, createEslintConfig, recommendedRules, allRules, presetRules, presetRuleNames, typedRules, astOnlyRules, typedRuleNames }`

## Presets

Default `createOxlintConfig()` / `createEslintConfig()` enable the **57 core rules** (`recommendedRules`: 39 AST-only + 18 TypeChecker-enhanced). Pass `presets` to opt into stack or org rule groups (71 registered rules total):

- `"react-ui"` (9): Radix/shadcn, Tailwind, RTL, and devtools hygiene (`icon-button-requires-tooltip`, `no-adhoc-loader`, `no-dialog-trigger-menu-item`, `no-disabled-tooltip-trigger`, `no-duplicated-conditional-classnames`, `no-inline-style-colors`, `no-physical-properties`, `no-portal-under-interactive-ancestor`, `no-static-devtools-import`)
- `"convex"` (1): `require-convex-return-validator`
- `"expo"` (2): `no-raw-touchables`, `no-unbound-widget-capture`
- `"effect"` (1, typed): `no-service-constructor-imports`
- `"org"` (1): `no-vague-names`
- `"all"`: enables every registered rule (`allRules`)

## Usage with Oxlint

```ts
import { createOxlintConfig } from "@joedeleeuw/antidrift/oxlint-config";
import { defineConfig } from "oxlint";

const antidrift = createOxlintConfig({
  presets: ["react-ui"],
});

export default defineConfig({
  jsPlugins: [...antidrift.jsPlugins],
  rules: {
    ...antidrift.rules,
  },
});
```

## Two-Host Setup (Oxlint + Typed ESLint)

To run the 39 core AST-only rules in Oxlint and the 18 core TypeChecker-enhanced rules in Typed ESLint without duplicate diagnostics (add matching `presets` to both configs when using opt-in presets):

```ts
// oxlint.config.mts
import { createOxlintConfig } from "@joedeleeuw/antidrift/oxlint-config";
import { defineConfig } from "oxlint";

const antidrift = createOxlintConfig({ typedRules: false });

export default defineConfig({
  jsPlugins: [...antidrift.jsPlugins],
  rules: { ...antidrift.rules },
});
```

```js
// eslint.config.mjs
import { createEslintConfig } from "@joedeleeuw/antidrift/eslint-config";

export default [
  createEslintConfig({
    files: ["**/*.{ts,tsx,mts,cts}"],
    typedOnly: true,
  }),
];
```

## Usage with ESLint (Flat Config)

```js
import { createEslintConfig } from "@joedeleeuw/antidrift/eslint-config";

export default [
  createEslintConfig({
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
  }),
];
```

### Swallowed-failure rules

Three AST-only core rules target failure-swallowing patterns across both Oxlint and ESLint:

- **`antidrift/no-catch-substitute`**: flags `catch` clauses whose binding is omitted or unread without rethrowing on every path, catches whose post-narrowing fallthrough substitutes a fixed value or status instead of rethrowing (while allowing `if (isMissing(e)) return null; throw e;` and `if (!(e instanceof Known)) throw e; return status;`), catches inside loops or stream/event callbacks that only log and drop the failure, and Promise `.catch` handlers that ignore the rejection and substitute a value. `finally` blocks are always exempt (including `await handle.close().catch(() => undefined)`). Outside `finally`, `.catch(() => <non-undefined>)` is always flagged; `.catch(() => undefined)` / `.catch(() => {})` is flagged on non-disposal call expressions (such as `await response.json().catch(() => undefined)`), while settlement guards on existing promise references (`tail = run.catch(() => undefined)`, `void aborted.catch(() => undefined)`) and discarded disposal calls (`void stopListener().catch(() => undefined)`) are exempt.
- **`antidrift/no-silent-schema-default`**: flags unchecked `schema.safeParse(x).data` (and destructuring `{ data }` without `success`/`error`), conditionals on a `safeParse` result's `.success` whose failure branch substitutes a value instead of throwing or reporting `.error` / returning an explicit failure response, and schema `.catch(<non-function value>)` (distinguished from Promise `.catch(fn)`). Accepts an opt-in `disallowDefaultInFiles: string[]` glob list (empty by default) to also forbid `.default(...)` on shared contract schema fields (for example `["packages/shared/**"]`), keeping CLI/UI schema defaults unaffected unless opted in.
- **`antidrift/no-error-text-classification`**: flags decisions made from error message or process `stderr` text via `.includes()`, `.startsWith()`, `.endsWith()`, `.match()`, or regex `.test()` (tracing through local `const` normalizations such as `cause instanceof Error ? cause.message.toLowerCase() : ""` and `errorText(cause)`), while exempting `assert`/`expect` checks.

### Progressive type information

Every rule runs on syntax and scope alone. When the ESLint parser also exposes `parserServices.program` (typescript-eslint with `projectService: true` or `project`), the schema rules additionally resolve runtime-schema provenance through the TypeChecker: a receiver whose type or symbol is declared by a runtime-schema package (`zod`, `valibot`, `effect/Schema`, ...) is proven even when the schema is imported from project code, and a receiver the checker cannot trace to such a package is treated as a plain value instead of falling back to name heuristics.

`optional-input-earns-optionality` is the one rule that needs the program: it resolves every call site of a component or exported function through the TypeChecker and reports an optional prop or parameter that no caller passes (delete it) or that every caller passes (make it required). A verdict requires a provably complete call-site set, so it abstains on spread props or arguments; references that escape a direct call or JSX element; default exports and `as default` re-exports; symbols reachable from a `package.json` entry (`exports`, `main`, `types`, mapped back through `rootDir`/`outDir` or a declaration entry), and every export of a package whose entries cannot be mapped to program source; modules whose namespace escapes (`export * as`, `import * as` used as a value or with a dynamic key, `import()`/`require()` results not immediately member-accessed); a nonliteral argument that does not prove supply through a required property; methods of subclassed classes or ones reachable through another assignable receiver type; props types shared outside the parameter; and declarations with no call site. Full coverage comes from typed ESLint (`projectService: true` or `project`); in Oxlint and untyped ESLint it reports nothing. Call sites in files outside the linted file's TypeScript program are not seen, so declarations reachable from another program must be exported through a package entry.

## Development

```bash
pnpm install
pnpm check       # tsc + oxlint self-lint + Oxlint/ESLint/tarball runtime smoke
```

### Writing a rule

Every rule is a plain `{ meta, create(context) }` module under `src/oxlint-plugin/` and must run unchanged in both hosts:

- Use `ESTree` nodes (including `.parent` links), `context.sourceCode`, and `context.sourceCode.getScope(node)`. Never import `@oxlint/plugins` runtime wrappers or ESLint-only APIs.
- Accept `files` and `excludeFiles` in `meta.schema` and gate `create` with `isRuleFile(context)` from `src/oxlint-plugin/shared/rule-scope.js`.
- Reuse the shared helpers before adding new ones: expression unwrapping, variable and const-initializer lookup live in `src/oxlint-plugin/shared/scope.js`; ESTree and JSX node helpers live in `src/oxlint-plugin/portable/ast.js`.
- Register the rule in `src/oxlint-plugin/index.js`; `pnpm check` verifies that every rule loads in Oxlint, ESLint, typed ESLint, and the packed tarball.

### What belongs here

- **Antidrift**: boundary, lexical, and AST invariants such as undecoded boundary input, appeasement casts, structural type forks, React render and state hygiene, and agent-drift smells.
- **`tsc` and `oxlint --type-aware`**: type-system invariants such as assignability, exhaustiveness, unsafe `any` flow, and floating promises.
- **`fallow`**: cross-file graph invariants such as unused exports, circular dependencies, and whole-repository duplication.

### Consolidated & Retired Rule IDs (`0.26.0` – `0.29.0`)

The following rule IDs were consolidated into their canonical owners or delegated to `oxlint --type-aware` / `tsc`:

| Retired Rule ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Canonical Owner                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `antidrift/no-as-never`, `antidrift/no-double-type-assertion`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `antidrift/no-appeasement-cast`                                                                                                                   |
| `antidrift/no-known-value-widening`, `antidrift/no-widen-then-assert`, `antidrift/no-unknown-type-alias`, `antidrift/no-erased-unknown-reparse`, `antidrift/no-redundant-unknown-helper`, `antidrift/no-partial-record-satisfies`                                                                                                                                                                                                                                                                                                                                       | `antidrift/no-appeasement-erasure`                                                                                                                |
| `antidrift/no-nullable-tuple`, `antidrift/no-nullable-failure-bag`, `antidrift/no-result-product-type`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `antidrift/no-contract-appeasement-projection`                                                                                                    |
| `antidrift/no-redeclared-owned-union`, `antidrift/no-parallel-sidecar-maps`, `antidrift/no-positional-options-read`, `antidrift/no-decoded-blob-column-restatement`, `antidrift/no-schema-field-rename`                                                                                                                                                                                                                                                                                                                                                                 | `antidrift/no-structural-type-fork`                                                                                                               |
| `antidrift/no-dual-key-alias-read`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `antidrift/no-compat-names`                                                                                                                       |
| `antidrift/no-single-adapter-seam`, `antidrift/no-test-only-seam`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `antidrift/no-hypothetical-seam`                                                                                                                  |
| `antidrift/no-spread-input-in-query-key`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `antidrift/require-query-key-factory`                                                                                                             |
| `antidrift/no-redundant-type-predicate`, `antidrift/no-underchecked-type-predicate`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `antidrift/valid-type-predicate`                                                                                                                  |
| `antidrift/no-branch-tree`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `antidrift/no-redundant-guard` (identical guard fallthrough) + `unicorn/prefer-switch` + `oxc/branches-sharing-code` (arrangement checks retired) |
| `antidrift/no-calling-components-as-functions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Oxlint `react/capitalized-calls` / ESLint `react-hooks/capitalized-calls`                                                                         |
| `antidrift/no-argument-mutation-side-effect`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Oxlint `eslint/no-param-reassign` / ESLint `no-param-reassign` (`{ props: true }`; property assignments only, not `Map.set`)                      |
| `antidrift/no-sql-string-concat`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `sql-template/no-unsafe-query` (template literals; binary `+` SQL concatenation retired as low priority)                                          |
| `antidrift/no-dated-comments`, `antidrift/no-tutorial-comments`, `antidrift/no-todo-without-issue`                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Retired (use `eslint/no-warning-comments` / repo comment policy)                                                                                  |
| `antidrift/no-fire-and-forget-async`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `typescript/no-floating-promises`, `typescript/no-misused-promises` (`oxlint --type-aware`)                                                       |
| `antidrift/no-string-Matched-union-switch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `typescript/switch-exhaustiveness-check` (`oxlint --type-aware`)                                                                                  |
| `antidrift/no-reflect-get`, `antidrift/no-lossy-bigint-to-number`, `antidrift/no-mutable-let-alias`, `antidrift/require-authz-check`, `antidrift/no-debug-residue-filenames`, `antidrift/no-bun-api-in-shared`, `antidrift/no-ambient-hotkey-format`, `antidrift/require-detached-label-shape`, `antidrift/no-centered-scroll-column`, `antidrift/no-raw-foreground-opacity`, `antidrift/no-raw-filename-write`, `antidrift/no-unformatted-number`, `antidrift/require-dir-on-rendered-name`, `antidrift/no-redacted-log-attribute-key`, `antidrift/docs-source-policy` | Retired (contrived, org-local, or replaced by `confine-owner` / TypeScript types)                                                                 |
