import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";

import {
  allRules,
  antidriftPlugin,
  astOnlyPreset,
  astOnlyRules,
  createEslintConfig,
  createOxlintConfig,
  eslintPreset,
  eslintTypedPreset,
  oxlintPreset,
  presetRuleNames,
  presetRules,
  recommendedRules,
  rules,
  typedRuleNames,
  typedRules,
} from "../src/index.js";
import { runAlgebraicRulesSmoke } from "./algebraic-rules-smoke.mjs";
import { runPackedConsumerSmoke } from "./packed-consumer-smoke.mjs";
import {
  badSource,
  expectedDiagnostics,
  expectedRules,
  goodSource,
} from "./smoke-fixtures.mjs";
import { runSwallowedFailureOptInSmoke } from "./swallowed-failure-smoke.mjs";
import { runTypedEslintSmoke } from "./typed-eslint-smoke.mjs";
import { verifyUnloadedOwnersNeedImport } from "./unloaded-owner-smoke.mjs";
import { runVagueNamesSmoke } from "./vague-names-smoke.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const expectedRuleCount = 71;
const expectedCoreCount = 57;
const expectedCoreTypedCount = 18;
const expectedCoreAstCount = 39;
const expectedTotalTypedCount = 19;

assert.equal(antidriftPlugin.meta.name, "antidrift");
const ruleNames = Object.keys(rules);
assert.equal(
  ruleNames.length,
  expectedRuleCount,
  `Expected ${expectedRuleCount} registered rules, got ${ruleNames.length}`
);
assert.equal(Object.keys(allRules).length, expectedRuleCount);
assert.equal(Object.keys(recommendedRules).length, expectedCoreCount);
assert.equal(typedRuleNames.length, expectedTotalTypedCount);
assert.equal(Object.keys(typedRules).length, expectedCoreTypedCount);
assert.equal(Object.keys(astOnlyRules).length, expectedCoreAstCount);
assert.equal(
  Object.keys(typedRules).length + Object.keys(astOnlyRules).length,
  expectedCoreCount
);
assert.equal(eslintTypedPreset.name, "antidrift/typed");
assert.deepEqual(eslintTypedPreset.rules, typedRules);
assert.deepEqual(astOnlyPreset.rules, astOnlyRules);
assert.deepEqual(
  createOxlintConfig({ presets: ["all"] }).rules,
  allRules,
  "presets: ['all'] must equal allRules"
);
assert.equal(
  Object.keys(createOxlintConfig({ presets: ["react-ui"] }).rules).length,
  expectedCoreCount + presetRuleNames["react-ui"].length
);
assert.equal(
  Object.keys(createOxlintConfig({ presets: ["convex", "expo"] }).rules).length,
  expectedCoreCount +
    presetRuleNames.convex.length +
    presetRuleNames.expo.length
);
assert.equal(
  Object.keys(
    createEslintConfig({ typedOnly: true, presets: ["effect"] }).rules
  ).length,
  expectedTotalTypedCount
);
assert.equal(
  recommendedRules["antidrift/no-inline-style-colors"],
  undefined,
  "Core recommendedRules must exclude opt-in react-ui rules"
);
assert.equal(
  recommendedRules["antidrift/no-vague-names"],
  undefined,
  "Core recommendedRules must exclude opt-in org rules"
);
assert.equal(
  presetRules["react-ui"]["antidrift/no-inline-style-colors"],
  "error"
);
assert.throws(
  () => createOxlintConfig({ presets: ["nonexistent-preset"] }),
  RangeError,
  "Unknown preset name must fail loudly with RangeError"
);
assert.throws(
  () => createOxlintConfig({ presets: ["toString"] }),
  RangeError,
  "Inherited Object.prototype key must fail with RangeError"
);
assert.throws(
  () => createOxlintConfig({ presets: "expo" }),
  TypeError,
  "Non-array presets must fail loudly with TypeError"
);
assert.equal(
  createOxlintConfig({ typedRules: false, presets: ["effect"] }).rules[
    "antidrift/no-service-constructor-imports"
  ],
  undefined,
  "typedRules: false must exclude typed effect preset rules"
);
const oxlintConfigExports = await import("../src/oxlint-config/index.js");
assert.equal(
  "selectAntidriftRules" in oxlintConfigExports,
  false,
  "Internal selectAntidriftRules helper must not leak on public oxlint-config exports"
);

for (const [name, rule] of Object.entries(rules)) {
  assert.equal(
    typeof rule?.create,
    "function",
    `Rule ${name} must expose create(context)`
  );
  assert.equal(
    allRules[`antidrift/${name}`],
    "error",
    `allRules must enable antidrift/${name}`
  );
  assert.ok(
    rule.meta?.schema?.[0]?.properties?.files,
    `Rule ${name} must accept 'files' in meta.schema`
  );
  assert.ok(
    rule.meta?.schema?.[0]?.properties?.excludeFiles,
    `Rule ${name} must accept 'excludeFiles' in meta.schema`
  );
}

assert.deepEqual(oxlintPreset.jsPlugins, ["@joedeleeuw/antidrift"]);
assert.equal(eslintPreset.plugins.antidrift, antidriftPlugin);

const workDir = mkdtempSync(join(tmpdir(), "antidrift-smoke-"));
try {
  const badFile = join(workDir, "bad.tsx");
  const goodFile = join(workDir, "good.tsx");
  const pkgJsonFile = join(workDir, "package.json");
  const oxlintConfigFile = join(workDir, "oxlint.config.json");

  writeFileSync(
    pkgJsonFile,
    JSON.stringify({
      name: "smoke-fixture",
      private: true,
      dependencies: {
        "@demo/sdk": "1.0.0",
        "@expo/ui": "1.0.0",
        "@tauri-apps/api": "2.0.0",
        react: "19.0.0",
        "react-native": "0.78.0",
        zod: "4.0.0",
      },
    }),
    "utf8"
  );
  writeFileSync(badFile, badSource, "utf8");
  writeFileSync(goodFile, goodSource, "utf8");
  writeFileSync(
    oxlintConfigFile,
    JSON.stringify(
      createOxlintConfig({
        pluginSpecifier: resolve(repoRoot, "src/oxlint-plugin/index.js"),
        presets: ["all"],
      }),
      null,
      2
    ),
    "utf8"
  );

  const oxlintBin = resolve(repoRoot, "node_modules/.bin/oxlint");

  const goodOut = execFileSync(
    oxlintBin,
    ["-c", oxlintConfigFile, "--format", "json", goodFile],
    { encoding: "utf8" }
  );
  const goodDiagnostics = JSON.parse(goodOut).diagnostics ?? [];
  assert.equal(
    goodDiagnostics.length,
    0,
    `Expected 0 oxlint diagnostics on good.ts, got: ${JSON.stringify(goodDiagnostics)}`
  );

  let badOut = "";
  try {
    badOut = execFileSync(
      oxlintBin,
      ["-c", oxlintConfigFile, "--format", "json", badFile],
      { encoding: "utf8" }
    );
  } catch (error) {
    badOut = String(error.stdout ?? "");
  }
  const oxlintDiagnostics = JSON.parse(badOut).diagnostics ?? [];
  assert.ok(
    oxlintDiagnostics.every(
      (diagnostic) =>
        typeof diagnostic.code === "string" && diagnostic.code.length > 0
    ),
    `Expected all Oxlint diagnostics to carry a rule code, got: ${JSON.stringify(oxlintDiagnostics.filter((diagnostic) => !diagnostic.code))}`
  );
  const oxlintCodes = new Set(
    oxlintDiagnostics.map((diagnostic) => diagnostic.code)
  );
  for (const expected of expectedRules) {
    const ruleSlug = expected.split("/")[1];
    const matched = [...oxlintCodes].some(
      (code) => code === expected || code === `antidrift(${ruleSlug})`
    );
    assert.ok(
      matched,
      `Expected Oxlint to report ${expected}, got codes: ${[...oxlintCodes].join(", ")}`
    );
  }
  for (const { ruleId, message, count } of expectedDiagnostics) {
    const ruleSlug = ruleId.split("/")[1];
    if (count !== undefined) {
      assert.equal(
        oxlintDiagnostics.filter(
          (diagnostic) =>
            diagnostic.code === `antidrift(${ruleSlug})` &&
            diagnostic.message === message
        ).length,
        count,
        `Expected ${count} Oxlint diagnostics: ${message}`
      );
    }
    assert.ok(
      oxlintDiagnostics.some(
        (diagnostic) =>
          (diagnostic.code === ruleId ||
            diagnostic.code === `antidrift(${ruleSlug})`) &&
          diagnostic.message === message
      ),
      `Expected Oxlint ${ruleId}: ${message}`
    );
  }

  const eslint = new ESLint({
    cwd: workDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: {
            ecmaFeatures: { jsx: true },
          },
        },
      },
      createEslintConfig({
        files: ["**/*.{ts,tsx}"],
        presets: ["all"],
      }),
    ],
  });

  const [eslintGood] = await eslint.lintFiles([goodFile]);
  assert.equal(
    eslintGood.messages.length,
    0,
    `Expected 0 ESLint diagnostics on good.ts, got: ${JSON.stringify(eslintGood.messages)}`
  );

  const [eslintBad] = await eslint.lintFiles([badFile]);
  const eslintRuleIds = new Set(
    eslintBad.messages.map((message) => message.ruleId)
  );
  for (const expected of expectedRules) {
    assert.ok(
      eslintRuleIds.has(expected),
      `Expected ESLint to report ${expected}, got: ${[...eslintRuleIds].join(", ")}`
    );
  }
  for (const { ruleId, message, count } of expectedDiagnostics) {
    if (count !== undefined) {
      assert.equal(
        eslintBad.messages.filter(
          (diagnostic) =>
            diagnostic.ruleId === ruleId && diagnostic.message === message
        ).length,
        count,
        `Expected ${count} ESLint diagnostics: ${message}`
      );
    }
    assert.ok(
      eslintBad.messages.some(
        (diagnostic) =>
          diagnostic.ruleId === ruleId && diagnostic.message === message
      ),
      `Expected ESLint ${ruleId}: ${message}`
    );
  }

  await runVagueNamesSmoke({ workDir, oxlintBin, oxlintConfigFile, eslint });
  await runAlgebraicRulesSmoke({
    workDir,
    repoRoot,
    oxlintBin,
    oxlintConfigFile,
  });
  runSwallowedFailureOptInSmoke({ workDir, repoRoot, oxlintBin });

  await runTypedEslintSmoke({
    workDir,
    repoRoot,
    goodFile,
    badFile,
    expectedRules,
    expectedDiagnostics,
  });
  await verifyUnloadedOwnersNeedImport(join(workDir, "unloaded-owners"));

  const packOut = execFileSync(
    "pnpm",
    ["pack", "--pack-destination", workDir],
    { cwd: repoRoot, encoding: "utf8" }
  )
    .trim()
    .split("\n")
    .at(-1);
  assert.ok(
    packOut && packOut.endsWith(".tgz"),
    `Unexpected pack output: ${packOut}`
  );
  await runPackedConsumerSmoke({
    tarballPath: resolve(workDir, packOut),
    workDir,
    repoRoot,
    goodFile,
    badFile,
    expectedRuleCount,
    expectedRules,
  });

  process.stdout.write(
    `Smoke passed: ${ruleNames.length} host-agnostic rules verified in Oxlint, ESLint, typed ESLint, and independent packed-tarball consumer.\n`
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
