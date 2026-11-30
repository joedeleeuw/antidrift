import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";

function extractTarballToConsumer(tarballPath, workDir) {
  const consumerDir = join(workDir, "packed-consumer");
  const pkgDir = join(consumerDir, "node_modules/@joedeleeuw/antidrift");
  mkdirSync(pkgDir, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    tarballPath,
    "--strip-components=1",
    "-C",
    pkgDir,
  ]);
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({
      name: "packed-consumer",
      private: true,
      type: "module",
      dependencies: {
        "@expo/ui": "1.0.0",
        react: "19.0.0",
        zod: "4.0.0",
      },
    }),
    "utf8"
  );
  return { consumerDir, pkgDir };
}

function assertExportTargetsExist(pkgDir, exportsMap) {
  const entries = [];
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (subpath === "./package.json") continue;
    const relTarget = typeof target === "string" ? target : target?.import;
    const typesTarget = typeof target === "object" ? target?.types : null;
    assert.equal(
      typeof relTarget,
      "string",
      `Export ${subpath} missing import target`
    );
    assert.ok(
      existsSync(resolve(pkgDir, relTarget)),
      `Packed tarball is missing export target ${relTarget} for ${subpath}`
    );
    if (typeof typesTarget === "string") {
      assert.ok(
        existsSync(resolve(pkgDir, typesTarget)),
        `Packed tarball is missing types target ${typesTarget} for ${subpath}`
      );
    }
    entries.push([subpath, relTarget]);
  }
  return entries;
}

async function verifyExportSubpaths(consumerDir, pkgDir, expectedRuleCount) {
  const manifest = JSON.parse(
    readFileSync(join(pkgDir, "package.json"), "utf8")
  );
  assert.deepEqual(
    manifest.dependencies ?? {},
    {},
    "Packed manifest must have zero runtime dependencies"
  );
  assert.equal(
    manifest.peerDependencies?.typescript,
    ">=5.0.0",
    "Packed manifest must declare typescript peerDependency"
  );
  assert.equal(
    manifest.peerDependenciesMeta?.typescript?.optional,
    true,
    "Packed manifest must declare typescript as optional peerDependency"
  );
  const entries = assertExportTargetsExist(pkgDir, manifest.exports ?? {});
  const loadedPairs = await Promise.all(
    entries.map(async ([subpath, relTarget]) => [
      subpath,
      await import(pathToFileURL(resolve(pkgDir, relTarget)).href),
    ])
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import root, { rules } from "@joedeleeuw/antidrift";',
        'import oxlintPlugin from "@joedeleeuw/antidrift/oxlint-plugin";',
        'import eslintPlugin from "@joedeleeuw/antidrift/eslint-plugin";',
        'import oxlintConfig from "@joedeleeuw/antidrift/oxlint-config";',
        'import eslintConfig from "@joedeleeuw/antidrift/eslint-config";',
        'import preset from "@joedeleeuw/antidrift/preset";',
        `if (Object.keys(rules).length !== ${expectedRuleCount}) throw new Error("Rule count mismatch");`,
        'if (!root?.rules || !oxlintPlugin?.rules || !eslintPlugin?.rules || !oxlintConfig?.rules || !eslintConfig?.rules || !preset?.rules) throw new Error("Missing rules");',
      ].join("\n"),
    ],
    { cwd: consumerDir, encoding: "utf8" }
  );
  return new Map(loadedPairs);
}

function runOxlintJson(oxlintBin, configPath, targetFile, consumerDir) {
  try {
    return JSON.parse(
      execFileSync(oxlintBin, ["-c", configPath, "--format=json", targetFile], {
        cwd: consumerDir,
        encoding: "utf8",
      })
    );
  } catch (error) {
    return JSON.parse(String(error.stdout ?? "{}"));
  }
}

function verifyConsumerOxlint(options) {
  const {
    consumerDir,
    pkgDir,
    repoRoot,
    createOxlintConfig,
    consumerGood,
    consumerBad,
    expectedRules,
  } = options;
  const consumerOxlintConfig = join(consumerDir, "oxlint.config.json");
  const pluginSpecifier = join(pkgDir, "src/oxlint-plugin/index.js");
  writeFileSync(
    consumerOxlintConfig,
    JSON.stringify(createOxlintConfig({ pluginSpecifier, presets: ["all"] })),
    "utf8"
  );
  const oxlintBin = resolve(repoRoot, "node_modules/.bin/oxlint");
  const goodOxlint = runOxlintJson(
    oxlintBin,
    consumerOxlintConfig,
    consumerGood,
    consumerDir
  );
  assert.equal(goodOxlint.diagnostics.length, 0);
  const badOxlint = runOxlintJson(
    oxlintBin,
    consumerOxlintConfig,
    consumerBad,
    consumerDir
  );
  const badCodes = new Set(
    (badOxlint.diagnostics ?? []).map((diag) => diag.code)
  );
  for (const expected of expectedRules) {
    const slug = expected.split("/")[1];
    assert.ok(
      badCodes.has(expected) || badCodes.has(`antidrift(${slug})`),
      `Packed consumer Oxlint missed ${expected}`
    );
  }
}

async function verifyConsumerEslint({
  consumerDir,
  createEslintConfig,
  consumerGood,
  consumerBad,
  expectedRules,
}) {
  const eslint = new ESLint({
    cwd: consumerDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: { ecmaFeatures: { jsx: true } },
        },
      },
      createEslintConfig({ files: ["**/*.{ts,tsx}"], presets: ["all"] }),
    ],
  });
  const [eslintGood, eslintBad] = await eslint.lintFiles([
    consumerGood,
    consumerBad,
  ]);
  assert.equal(
    eslintGood.messages.length,
    0,
    `Packed consumer ESLint reported on good.tsx: ${JSON.stringify(eslintGood.messages)}`
  );
  const badRuleIds = new Set(
    eslintBad.messages.map((message) => message.ruleId)
  );
  for (const expected of expectedRules) {
    assert.ok(
      badRuleIds.has(expected),
      `Packed consumer ESLint missed ${expected}`
    );
  }
}

function populateAndVerifyOxlint({
  consumerDir,
  pkgDir,
  repoRoot,
  goodFile,
  badFile,
  createOxlintConfig,
  expectedRules,
}) {
  const consumerGood = join(consumerDir, "good.tsx");
  const consumerBad = join(consumerDir, "bad.tsx");
  copyFileSync(goodFile, consumerGood);
  copyFileSync(badFile, consumerBad);
  verifyConsumerOxlint({
    consumerDir,
    pkgDir,
    repoRoot,
    createOxlintConfig,
    consumerGood,
    consumerBad,
    expectedRules,
  });
  return { consumerGood, consumerBad };
}

function assertTypeScriptAbsentAndPluginLoads(consumerDir) {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'try { await import("typescript"); process.exit(1); } catch { process.exit(0); }',
    ],
    { cwd: consumerDir, encoding: "utf8" }
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import plugin from "@joedeleeuw/antidrift/oxlint-plugin"; if (!plugin?.rules) process.exit(1);',
    ],
    { cwd: consumerDir, encoding: "utf8" }
  );
}

function verifyOxlintOnlyConsumer({
  tarballPath,
  workDir,
  repoRoot,
  goodFile,
  badFile,
  createOxlintConfig,
  expectedRules,
}) {
  const consumerDir = join(workDir, "oxlint-only-consumer");
  const pkgDir = join(consumerDir, "node_modules/@joedeleeuw/antidrift");
  mkdirSync(pkgDir, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    tarballPath,
    "--strip-components=1",
    "-C",
    pkgDir,
  ]);
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({
      name: "oxlint-only-consumer",
      private: true,
      type: "module",
      dependencies: {
        "@expo/ui": "1.0.0",
        react: "19.0.0",
        zod: "4.0.0",
      },
    }),
    "utf8"
  );
  assertTypeScriptAbsentAndPluginLoads(consumerDir);
  populateAndVerifyOxlint({
    consumerDir,
    pkgDir,
    repoRoot,
    goodFile,
    badFile,
    createOxlintConfig,
    expectedRules,
  });
}

function symlinkConsumerDeps(consumerDir, repoRoot) {
  mkdirSync(join(consumerDir, "node_modules/@typescript-eslint"), {
    recursive: true,
  });
  for (const pkg of [
    "@typescript-eslint/parser",
    "typescript",
    "oxlint",
    "eslint",
  ]) {
    symlinkSync(
      resolve(repoRoot, "node_modules", pkg),
      join(consumerDir, "node_modules", pkg),
      "dir"
    );
  }
}

function setupPackedTypedConsumer(tarballPath, workDir, repoRoot) {
  const consumerDir = join(workDir, "packed-typed-consumer");
  const pkgDir = join(consumerDir, "node_modules/@joedeleeuw/antidrift");
  mkdirSync(pkgDir, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    tarballPath,
    "--strip-components=1",
    "-C",
    pkgDir,
  ]);
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({
      name: "packed-typed-consumer",
      private: true,
      type: "module",
    }),
    "utf8"
  );
  writeFileSync(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "preserve",
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["*.ts", "*.tsx"],
    }),
    "utf8"
  );
  symlinkConsumerDeps(consumerDir, repoRoot);
  return consumerDir;
}

function verifyHostConfigTypecheck(consumerDir, repoRoot) {
  const probePath = join(consumerDir, "host-config-types.ts");
  writeFileSync(
    probePath,
    [
      'import { defineConfig as defineOxlintConfig } from "oxlint";',
      'import { defineConfig as defineEslintConfig } from "eslint/config";',
      'import { createOxlintConfig } from "@joedeleeuw/antidrift/oxlint-config";',
      'import { createEslintConfig } from "@joedeleeuw/antidrift/eslint-config";',
      "",
      'const antidriftOxlint = createOxlintConfig({ presets: ["react-ui"] });',
      "export const oxlintConfig = defineOxlintConfig({",
      "  jsPlugins: [...antidriftOxlint.jsPlugins],",
      "  rules: { ...antidriftOxlint.rules },",
      "});",
      "export const eslintConfig = defineEslintConfig(",
      '  createEslintConfig({ files: ["**/*.{ts,tsx}"], presets: ["org"] })',
      ");",
    ].join("\n"),
    "utf8"
  );
  execFileSync(
    resolve(repoRoot, "node_modules/.bin/tsc"),
    ["-p", join(consumerDir, "tsconfig.json"), "--pretty", "false"],
    { cwd: consumerDir, encoding: "utf8" }
  );
}

async function verifyPackedTypedConsumer({
  tarballPath,
  workDir,
  repoRoot,
  createEslintConfig,
}) {
  const consumerDir = setupPackedTypedConsumer(tarballPath, workDir, repoRoot);
  verifyHostConfigTypecheck(consumerDir, repoRoot);
  const typedGood = join(consumerDir, "good.ts");
  const typedBad = join(consumerDir, "bad.ts");
  writeFileSync(
    typedGood,
    'export function greet(name: string) { return "Hello " + name; }\n',
    "utf8"
  );
  writeFileSync(
    typedBad,
    'export function joinPath(root: string, leaf?: string) {\n  return leaf === undefined ? root : root + "/" + leaf;\n}\nexport const assetPaths = [joinPath("/a", "b"), joinPath("/c", "d")];\n',
    "utf8"
  );
  const eslint = new ESLint({
    cwd: consumerDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: {
            projectService: { EXPERIMENTAL_backend: "tsgo" },
            tsconfigRootDir: consumerDir,
          },
        },
      },
      createEslintConfig({ files: ["**/*.{ts,tsx}"], presets: ["all"] }),
    ],
  });
  const [eslintGood, eslintBad] = await eslint.lintFiles([typedGood, typedBad]);
  assert.equal(
    eslintGood.messages.length,
    0,
    `Packed typed ESLint reported on good.ts: ${JSON.stringify(eslintGood.messages)}`
  );
  assert.ok(
    eslintBad.messages.some(
      (message) =>
        message.ruleId === "antidrift/optional-input-earns-optionality" ||
        message.ruleId?.startsWith("antidrift/")
    ),
    `Packed typed ESLint should report antidrift diagnostics on bad.ts: ${JSON.stringify(eslintBad.messages)}`
  );
}

export async function runPackedConsumerSmoke(options) {
  const {
    tarballPath,
    workDir,
    repoRoot,
    goodFile,
    badFile,
    expectedRuleCount,
    expectedRules,
  } = options;
  const { consumerDir, pkgDir } = extractTarballToConsumer(
    tarballPath,
    workDir
  );
  const loadedModules = await verifyExportSubpaths(
    consumerDir,
    pkgDir,
    expectedRuleCount
  );
  const { createEslintConfig } = loadedModules.get("./eslint-config");
  const { createOxlintConfig } = loadedModules.get("./oxlint-config");
  const { consumerGood, consumerBad } = populateAndVerifyOxlint({
    consumerDir,
    pkgDir,
    repoRoot,
    goodFile,
    badFile,
    createOxlintConfig,
    expectedRules,
  });
  await verifyConsumerEslint({
    consumerDir,
    createEslintConfig,
    consumerGood,
    consumerBad,
    expectedRules,
  });
  verifyOxlintOnlyConsumer({
    tarballPath,
    workDir,
    repoRoot,
    goodFile,
    badFile,
    createOxlintConfig,
    expectedRules,
  });
  await verifyPackedTypedConsumer({
    tarballPath,
    workDir,
    repoRoot,
    createEslintConfig,
  });
}
