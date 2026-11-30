import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";

import { createEslintConfig, createOxlintConfig, rules } from "../src/index.js";
import { isFsReadError } from "../src/oxlint-plugin/shared/fs-errors.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const OXLINT_BIN = resolve(REPO_ROOT, "node_modules/.bin/oxlint");
const SCRIPT_PATH = resolve(import.meta.dirname, "corpus-rates.mjs");
const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|integration|smoke|fixtures?|examples?|benchmarks?)\/|(?:^|\/)smoke-[^/]+\.[cm]?[jt]sx?$|\.(?:test|spec|e2e|stories|bench)\.[cm]?[jt]sx?$/iu;
const TS_FILE_RE = /\.[cm]?tsx?$/u;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next"]);
const MISSING_MODULE_CODES = new Set([
  "MODULE_NOT_FOUND",
  "ERR_MODULE_NOT_FOUND",
]);

const ARG_HANDLERS = {
  "--corpus": (options, next) => {
    options.corpusPath = resolve(next);
  },
  "--root": (options, next) => {
    options.cloneRoots.push(resolve(next));
  },
  "--repo": (options, next) => {
    const splitAt = next.indexOf(":");
    const role = splitAt > 0 ? next.slice(0, splitAt) : "local";
    const dir = resolve(splitAt > 0 ? next.slice(splitAt + 1) : next);
    options.extraRepos.push({ name: basename(dir), role, dir });
  },
  "--mode": (options, next) => {
    if (next === "ast" || next === "typed") options.mode = next;
  },
  "--presets": (options, next) => {
    if (next === "core" || next === "all") options.presets = next;
  },
  "--rules": (options, next) => {
    options.ruleFilter = new Set(next.split(",").filter(Boolean));
  },
  "--eslint-rule": (options, next) => {
    for (const ruleId of next.split(",").filter(Boolean)) {
      options.eslintRules.add(ruleId);
    }
  },
  "--extra-plugin": (options, next) => {
    for (const spec of next.split(",").filter(Boolean)) {
      options.extraPlugins.push(spec);
    }
  },
  "--filter": (options, next) => {
    options.repoFilter = new Set(next.split(",").filter(Boolean));
  },
  "--samples": (options, next) => {
    options.samples = Number.parseInt(next, 10) || 0;
  },
  "--max-files": (options, next) => {
    options.maxFilesPerRepo = Number.parseInt(next, 10) || 0;
  },
  "--concurrency": (options, next) => {
    options.concurrency = Math.max(1, Number.parseInt(next, 10) || 4);
  },
  "--typed-worker": (options, next) => {
    options.workerPayload = next;
  },
  "--eslint-worker": (options, next) => {
    options.workerPayload = next;
  },
};

function parseArgs(argv) {
  const options = {
    corpusPath: null,
    cloneRoots: [],
    extraRepos: [],
    mode: "ast",
    presets: "core",
    ruleFilter: null,
    eslintRules: new Set(),
    extraPlugins: [],
    repoFilter: null,
    samples: 5,
    includeTests: false,
    maxFilesPerRepo: 0,
    concurrency: 4,
    workerPayload: null,
  };
  for (let idx = 0; idx < argv.length; idx += 1) {
    const flag = argv[idx];
    if (flag === "--include-tests") {
      options.includeTests = true;
      continue;
    }
    const handler = Object.hasOwn(ARG_HANDLERS, flag)
      ? ARG_HANDLERS[flag]
      : null;
    const next = argv[idx + 1];
    if (handler && next) {
      handler(options, next);
      idx += 1;
    }
  }
  return options;
}

function resolveTargets(options) {
  const targets = [...options.extraRepos];
  if (!options.corpusPath) return targets;
  const parsed = JSON.parse(readFileSync(options.corpusPath, "utf8"));
  for (const entry of parsed.clones ?? []) {
    if (!entry.languages?.includes("typescript")) continue;
    if (options.repoFilter && !options.repoFilter.has(entry.name)) continue;
    const foundDir = options.cloneRoots
      .map((root) => join(root, entry.name))
      .find((candidate) => existsSync(candidate));
    if (foundDir) {
      targets.push({ name: entry.name, role: entry.role, dir: foundDir });
    }
  }
  return targets;
}

function listRepoTsFiles(repoDir, options) {
  if (!existsSync(join(repoDir, ".git"))) return [];
  const raw = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = raw
    .split("\0")
    .filter(
      (rel) =>
        TS_FILE_RE.test(rel) &&
        !rel.endsWith(".d.ts") &&
        !rel.endsWith(".d.mts") &&
        !rel.endsWith(".d.cts") &&
        !rel.includes("/_generated/") &&
        !rel.includes("/generated/") &&
        (options.includeTests || !TEST_PATH_RE.test(rel))
    );
  return options.maxFilesPerRepo > 0
    ? files.slice(0, options.maxFilesPerRepo)
    : files;
}

function parsePluginSpec(spec) {
  const match = /^([@a-z0-9_/-]+)=(.+)$/iu.exec(spec);
  return match
    ? { alias: match[1], source: match[2] }
    : { alias: null, source: spec };
}

function isPathSpecifier(source) {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith("file://")
  );
}

function isMissingModuleError(cause) {
  return (
    typeof cause === "object" &&
    cause !== null &&
    typeof cause.code === "string" &&
    MISSING_MODULE_CODES.has(cause.code)
  );
}

function resolveDirectoryEntry(dirPath) {
  const pkgJsonPath = join(dirPath, "package.json");
  if (existsSync(pkgJsonPath)) {
    const packageRequire = createRequire(pkgJsonPath);
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    for (const specifier of [
      typeof pkg?.name === "string" ? pkg.name : null,
      ".",
    ]) {
      if (!specifier) continue;
      try {
        return packageRequire.resolve(specifier);
      } catch (cause) {
        if (!isMissingModuleError(cause)) throw cause;
      }
    }
  }
  const fallbackIndex = join(dirPath, "index.js");
  return existsSync(fallbackIndex) ? fallbackIndex : null;
}

function resolvePackageEntry(source) {
  const anchors = [join(REPO_ROOT, "package.json")];
  const cwdPkg = join(process.cwd(), "package.json");
  if (cwdPkg !== anchors[0]) anchors.push(cwdPkg);
  const nodePath = process.env.NODE_PATH;
  if (typeof nodePath === "string" && nodePath.length > 0) {
    for (const extraDir of nodePath.split(delimiter).filter(Boolean)) {
      anchors.push(join(resolve(extraDir), "_anchor.js"));
    }
  }
  for (const anchor of anchors) {
    try {
      return createRequire(anchor).resolve(source);
    } catch (cause) {
      if (!isMissingModuleError(cause)) throw cause;
    }
  }
  throw new Error(
    `Cannot load ESLint plugin "${source}" (not installed). Install it locally without adding to published dependencies (e.g. \`pnpm add -D ${source}\`) or pass a plugin path via --extra-plugin.`
  );
}

function resolveExternalModulePath(source) {
  if (source.startsWith("file://")) return source;
  if (!isPathSpecifier(source)) return resolvePackageEntry(source);
  const absPath = resolve(source);
  if (existsSync(absPath)) {
    if (statSync(absPath).isDirectory()) {
      const entry = resolveDirectoryEntry(absPath);
      if (entry) return entry;
    } else {
      return absPath;
    }
  }
  throw new Error(
    `Cannot load ESLint plugin at "${source}": path does not exist or has no resolvable entry.`
  );
}

async function importPluginModule(entryPath) {
  const targetUrl = entryPath.startsWith("file://")
    ? entryPath
    : pathToFileURL(entryPath).href;
  const imported = await import(targetUrl);
  const candidate = imported.default ?? imported;
  let plugin = null;
  if (candidate?.rules) {
    plugin = candidate;
  } else if (candidate?.plugin?.rules) {
    plugin = candidate.plugin;
  }
  if (!plugin) {
    throw new Error(
      `Module "${entryPath}" does not export a valid ESLint plugin object with a 'rules' map.`
    );
  }
  return plugin;
}

function derivePluginPrefix(source, alias, plugin) {
  if (alias) return alias;
  const candidate = isPathSpecifier(source)
    ? (plugin.meta?.name ?? basename(source))
    : source;
  if (candidate === "typescript-eslint") return "@typescript-eslint";
  if (candidate.startsWith("@")) {
    const [scope, pkg = ""] = candidate.split("/");
    if (pkg === "eslint-plugin") return scope;
    if (pkg.startsWith("eslint-plugin-")) {
      return `${scope}/${pkg.slice("eslint-plugin-".length)}`;
    }
    return candidate;
  }
  return candidate.startsWith("eslint-plugin-")
    ? candidate.slice("eslint-plugin-".length)
    : candidate;
}

function inferPluginPackage(prefix) {
  if (prefix.startsWith("@")) {
    const [scope, sub] = prefix.split("/");
    return sub ? `${scope}/eslint-plugin-${sub}` : `${scope}/eslint-plugin`;
  }
  return `eslint-plugin-${prefix}`;
}

function splitRuleFilter(options) {
  const antidriftSlugs = new Set();
  const externalRules = new Set(options.eslintRules);
  for (const rawRule of options.ruleFilter ?? []) {
    if (Object.hasOwn(rules, rawRule)) {
      antidriftSlugs.add(rawRule);
    } else if (rawRule.startsWith("antidrift/")) {
      const slug = rawRule.slice("antidrift/".length);
      if (!Object.hasOwn(rules, slug)) {
        throw new Error(`Unknown antidrift rule "${rawRule}".`);
      }
      antidriftSlugs.add(slug);
    } else {
      externalRules.add(rawRule);
    }
  }
  return { antidriftSlugs, externalRules };
}

async function prepareExternalEslint(options) {
  const { antidriftSlugs, externalRules } = splitRuleFilter(options);
  const pluginsByPrefix = new Map();

  const registerSpec = async (spec) => {
    const { alias, source } = parsePluginSpec(spec);
    const entryPath = resolveExternalModulePath(source);
    const plugin = await importPluginModule(entryPath);
    const prefix = derivePluginPrefix(source, alias, plugin);
    pluginsByPrefix.set(prefix, { prefix, entryPath, plugin });
  };

  await Promise.all(options.extraPlugins.map(registerSpec));

  const missingPrefixes = new Set();
  for (const ruleId of externalRules) {
    const splitAt = ruleId.lastIndexOf("/");
    if (splitAt <= 0) continue;
    const prefix = ruleId.slice(0, splitAt);
    if (!pluginsByPrefix.has(prefix)) missingPrefixes.add(prefix);
  }
  await Promise.all(
    [...missingPrefixes].map((prefix) =>
      registerSpec(`${prefix}=${inferPluginPackage(prefix)}`)
    )
  );

  for (const ruleId of externalRules) {
    const splitAt = ruleId.lastIndexOf("/");
    if (splitAt <= 0) continue;
    const prefix = ruleId.slice(0, splitAt);
    const shortName = ruleId.slice(splitAt + 1);
    const loaded = pluginsByPrefix.get(prefix);
    if (!loaded?.plugin.rules?.[shortName]) {
      throw new Error(
        `ESLint rule "${ruleId}" was not found in plugin "${prefix}".`
      );
    }
  }

  const externalRuleConfig = {};
  if (externalRules.size > 0) {
    for (const ruleId of externalRules) externalRuleConfig[ruleId] = "error";
  } else {
    for (const { prefix, plugin } of pluginsByPrefix.values()) {
      for (const [shortName, definition] of Object.entries(plugin.rules)) {
        if (!definition?.meta?.deprecated) {
          externalRuleConfig[`${prefix}/${shortName}`] = "error";
        }
      }
    }
  }

  const includeAntidrift = antidriftSlugs.size > 0 || externalRules.size === 0;

  return {
    antidriftSlugs,
    includeAntidrift,
    plugins: [...pluginsByPrefix.values()].map(({ prefix, entryPath }) => ({
      prefix,
      entryPath,
    })),
    externalRuleConfig,
  };
}

function selectedRuleOverrides(antidriftSlugs) {
  if (antidriftSlugs.size === 0) return {};
  return Object.fromEntries(
    Object.keys(rules).map((slug) => [
      `antidrift/${slug}`,
      antidriftSlugs.has(slug) ? "error" : "off",
    ])
  );
}

function normalizeRuleId(code) {
  if (typeof code !== "string") return "";
  const oxlintMatch = /^antidrift\(([^)]+)\)$/u.exec(code);
  if (oxlintMatch) return oxlintMatch[1];
  return code.startsWith("antidrift/") ? code.slice("antidrift/".length) : code;
}

function recordFinding(stats, target, finding, sampleLimit) {
  const { role, name } = target;
  const key = `${role}\0${finding.rule}`;
  stats.hits.set(key, (stats.hits.get(key) ?? 0) + 1);
  stats.seenRules.add(finding.rule);
  if (sampleLimit <= 0) return;
  let bucket = stats.samples.get(key);
  if (!bucket) {
    bucket = [];
    stats.samples.set(key, bucket);
  }
  if (bucket.length < sampleLimit) {
    bucket.push(`${name}/${finding.file}:${finding.line} ${finding.message}`);
  }
}

function scanRepoAst(target, relFiles, configFile, stats, scanOptions) {
  const { sampleLimit, selected } = scanOptions;
  const batchSize = 400;
  for (let start = 0; start < relFiles.length; start += batchSize) {
    const batch = relFiles.slice(start, start + batchSize);
    let stdout = "";
    try {
      stdout = execFileSync(
        OXLINT_BIN,
        ["-c", configFile, "--format", "json", ...batch],
        { cwd: target.dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
      );
    } catch (error) {
      stdout = String(error.stdout ?? "");
    }
    if (!stdout.trim()) continue;
    let payload;
    try {
      payload = JSON.parse(stdout);
    } catch (cause) {
      if (cause instanceof SyntaxError) continue;
      throw cause;
    }
    for (const diagnostic of payload.diagnostics ?? []) {
      const code = typeof diagnostic.code === "string" ? diagnostic.code : "";
      const match = /^antidrift\(([^)]+)\)$/u.exec(code);
      if (!match) continue;
      const rule = match[1];
      if (selected.size > 0 && !selected.has(rule)) continue;
      const span = diagnostic.labels?.[0]?.span;
      recordFinding(
        stats,
        target,
        {
          rule,
          file: diagnostic.filename ?? "",
          line: span?.line ?? 0,
          message: diagnostic.message ?? "",
        },
        sampleLimit
      );
    }
  }
}

async function createWorkerEslint(repoDir, payload) {
  const tsgoProjectService = payload.typed
    ? { EXPERIMENTAL_backend: "tsgo" }
    : false;
  const parserOptions = payload.typed
    ? {
        projectService: tsgoProjectService,
        tsconfigRootDir: repoDir,
        ecmaFeatures: { jsx: true },
      }
    : { ecmaFeatures: { jsx: true } };
  const overrideConfig = [
    {
      files: ["**/*.{ts,tsx,mts,cts}"],
      linterOptions: { reportUnusedDisableDirectives: "off" },
      languageOptions: { parser: tsParser, parserOptions },
    },
  ];
  if (payload.includeAntidrift) {
    const antidriftSlugs = new Set(payload.antidriftSlugs);
    overrideConfig.push(
      createEslintConfig({
        files: ["**/*.{ts,tsx,mts,cts}"],
        typedOnly: payload.typed && antidriftSlugs.size === 0,
        projectService: tsgoProjectService,
        presets:
          antidriftSlugs.size > 0 || payload.presets === "all" ? ["all"] : [],
        rules: selectedRuleOverrides(antidriftSlugs),
      })
    );
  }
  const externalPlugins = Object.fromEntries(
    await Promise.all(
      (payload.extraPlugins ?? []).map(async ({ prefix, entryPath }) => [
        prefix,
        await importPluginModule(entryPath),
      ])
    )
  );
  if (
    Object.keys(externalPlugins).length > 0 ||
    Object.keys(payload.externalRuleConfig ?? {}).length > 0
  ) {
    overrideConfig.push({
      files: ["**/*.{ts,tsx,mts,cts}"],
      plugins: externalPlugins,
      rules: payload.externalRuleConfig ?? {},
    });
  }
  return new ESLint({
    cwd: repoDir,
    overrideConfigFile: true,
    overrideConfig,
  });
}

function hasAnyTsConfig(repoDir, maxDepth = 3) {
  const stack = [{ dir: repoDir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (existsSync(join(current.dir, "tsconfig.json"))) return true;
    if (current.depth >= maxDepth) continue;
    let entries = [];
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch (cause) {
      if (isFsReadError(cause)) continue;
      throw cause;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      stack.push({
        dir: join(current.dir, entry.name),
        depth: current.depth + 1,
      });
    }
  }
  return false;
}

function isEnabledWorkerRule(rawRuleId, payload) {
  if (typeof rawRuleId !== "string" || rawRuleId.length === 0) return false;
  if (rawRuleId.startsWith("antidrift/")) {
    if (!payload.includeAntidrift) return false;
    const slug = rawRuleId.slice("antidrift/".length);
    return (
      payload.antidriftSlugs.length === 0 ||
      payload.antidriftSlugs.includes(slug)
    );
  }
  return Object.hasOwn(payload.externalRuleConfig ?? {}, rawRuleId);
}

async function runEslintWorker(payloadPath) {
  const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
  const eslint = await createWorkerEslint(payload.dir, payload);
  const batches = [];
  for (let start = 0; start < payload.relFiles.length; start += 80) {
    batches.push(payload.relFiles.slice(start, start + 80));
  }
  const findings = [];
  let linted = 0;
  let failedBatches = 0;
  await batches.reduce(
    (chain, batch) =>
      chain.then(async () => {
        let batchReports;
        try {
          batchReports = await eslint.lintFiles(batch);
        } catch (cause) {
          failedBatches += 1;
          process.stderr.write(
            `[worker-warn] ${payload.name}: batch failed: ${String(cause)}\n`
          );
          return;
        }
        for (const report of batchReports) {
          if (report.fatalErrorCount > 0) continue;
          linted += 1;
          const rel = report.filePath.startsWith(payload.dir)
            ? report.filePath.slice(payload.dir.length + 1)
            : report.filePath;
          for (const diagnostic of report.messages) {
            if (!isEnabledWorkerRule(diagnostic.ruleId, payload)) continue;
            const rule = normalizeRuleId(diagnostic.ruleId);
            if (!rule) continue;
            findings.push({
              rule,
              file: rel,
              line: diagnostic.line ?? 0,
              message: diagnostic.message,
            });
          }
        }
      }),
    Promise.resolve()
  );
  tsParser.clearCaches?.();
  if (linted === 0 && failedBatches > 0) {
    process.exitCode = 1;
    return;
  }
  writeFileSync(
    payload.outputPath,
    JSON.stringify({ linted, findings }),
    "utf8"
  );
}

function spawnEslintWorker({
  target,
  relFiles,
  options,
  externalConfig,
  workDir,
  index,
}) {
  const payloadPath = join(workDir, `worker-${index}.in.json`);
  const outputPath = join(workDir, `worker-${index}.out.json`);
  writeFileSync(
    payloadPath,
    JSON.stringify({
      name: target.name,
      dir: target.dir,
      typed: options.mode === "typed",
      presets: options.presets,
      includeAntidrift: externalConfig.includeAntidrift,
      antidriftSlugs: [...externalConfig.antidriftSlugs],
      extraPlugins: externalConfig.plugins,
      externalRuleConfig: externalConfig.externalRuleConfig,
      relFiles,
      outputPath,
    }),
    "utf8"
  );
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [
        "--max-old-space-size=6144",
        SCRIPT_PATH,
        "--eslint-worker",
        payloadPath,
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => {
      const tag = options.mode === "typed" ? "typed" : "eslint";
      if (code !== 0 || !existsSync(outputPath)) {
        process.stderr.write(
          `[${tag}] ${target.role}:${target.name} FAILED (exit ${String(code)})${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}\n`
        );
        resolvePromise(null);
        return;
      }
      const parsed = JSON.parse(readFileSync(outputPath, "utf8"));
      process.stderr.write(
        `[${tag}] ${target.role}:${target.name} -> ${parsed.linted} files, ${parsed.findings.length} hits\n`
      );
      resolvePromise(parsed);
    });
  });
}

async function runEslintTargets(
  targets,
  options,
  externalConfig,
  workDir,
  stats
) {
  const runnable = [];
  for (const target of targets) {
    const relFiles = listRepoTsFiles(target.dir, options);
    if (relFiles.length === 0) continue;
    if (
      options.mode === "typed" &&
      (!hasAnyTsConfig(target.dir) ||
        !existsSync(join(target.dir, "node_modules")))
    ) {
      stats.incomplete.push(`${target.role}:${target.name}`);
      continue;
    }
    runnable.push({ target, relFiles });
  }
  let cursor = 0;
  const workerCount = Math.min(options.concurrency, runnable.length);
  const runNext = async () => {
    if (cursor >= runnable.length) return;
    const idx = cursor;
    cursor += 1;
    const { target, relFiles } = runnable[idx];
    const workerReport = await spawnEslintWorker({
      target,
      relFiles,
      options,
      externalConfig,
      workDir,
      index: idx,
    });
    if (!workerReport) {
      stats.incomplete.push(`${target.role}:${target.name}(worker-failed)`);
    } else {
      for (const finding of workerReport.findings) {
        recordFinding(stats, target, finding, options.samples);
      }
      stats.filesByRole.set(
        target.role,
        (stats.filesByRole.get(target.role) ?? 0) + workerReport.linted
      );
      stats.qualified.push(
        `${target.role}:${target.name}(${workerReport.linted})`
      );
    }
    await runNext();
  };
  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
}

function describeScope(options, externalConfig) {
  const externalCount = Object.keys(externalConfig.externalRuleConfig).length;
  const antidriftCount = externalConfig.antidriftSlugs.size;
  if (externalCount > 0 || antidriftCount > 0) {
    if (!externalConfig.includeAntidrift) {
      return `external (${externalCount} rules)`;
    }
    if (antidriftCount > 0 && externalCount === 0) {
      return `filtered (${antidriftCount} rules)`;
    }
    let baseLabel = options.presets === "all" ? "71 antidrift" : "57 antidrift";
    if (antidriftCount > 0) baseLabel = `${antidriftCount} antidrift`;
    return `${baseLabel} + ${externalCount} external`;
  }
  return options.presets === "all" ? "all (71 rules)" : "core (57 rules)";
}

function formatReport(stats, options, externalConfig) {
  const roles = [...stats.filesByRole.keys()].toSorted();
  const lines = [
    `Mode: ${options.mode} | Scope: ${describeScope(options, externalConfig)} | Qualified repos: ${stats.qualified.length} | Incomplete: ${stats.incomplete.length}`,
  ];
  for (const role of roles) {
    lines.push(`  role=${role} files=${stats.filesByRole.get(role) ?? 0}`);
  }
  lines.push("");
  const header =
    "rule".padEnd(42) +
    roles.map((role) => `${role} (/1k | raw)`.padStart(26)).join("");
  lines.push(header);
  for (const rule of [...stats.seenRules].toSorted()) {
    const cols = roles.map((role) => {
      const count = stats.hits.get(`${role}\0${rule}`) ?? 0;
      const total = stats.filesByRole.get(role) ?? 1;
      const rate = ((count / total) * 1000).toFixed(1);
      return `${rate} | ${count}`.padStart(26);
    });
    lines.push(rule.padEnd(42) + cols.join(""));
  }
  if (options.samples > 0 && stats.seenRules.size > 0) {
    lines.push("", "Samples:");
    for (const rule of [...stats.seenRules].toSorted()) {
      for (const role of roles) {
        const bucket = stats.samples.get(`${role}\0${rule}`) ?? [];
        if (bucket.length === 0) continue;
        lines.push(`  [${role}] ${rule}:`);
        for (const sample of bucket) lines.push(`    - ${sample}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

function runAstOxlintTargets(targets, options, externalConfig, workDir, stats) {
  const configFile = join(workDir, "oxlint.config.json");
  writeFileSync(
    configFile,
    JSON.stringify(
      createOxlintConfig({
        pluginSpecifier: resolve(REPO_ROOT, "src/oxlint-plugin/index.js"),
        presets:
          externalConfig.antidriftSlugs.size > 0 || options.presets === "all"
            ? ["all"]
            : [],
        rules: selectedRuleOverrides(externalConfig.antidriftSlugs),
      }),
      null,
      2
    ),
    "utf8"
  );
  for (const target of targets) {
    const relFiles = listRepoTsFiles(target.dir, options);
    if (relFiles.length === 0) continue;
    stats.filesByRole.set(
      target.role,
      (stats.filesByRole.get(target.role) ?? 0) + relFiles.length
    );
    stats.qualified.push(`${target.role}:${target.name}(${relFiles.length})`);
    scanRepoAst(target, relFiles, configFile, stats, {
      sampleLimit: options.samples,
      selected: externalConfig.antidriftSlugs,
    });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.workerPayload) {
    await runEslintWorker(options.workerPayload);
    return;
  }
  const targets = resolveTargets(options);
  if (targets.length === 0) {
    process.stderr.write(
      "Usage: node scripts/corpus-rates.mjs --corpus <corpus.json> --root <dir> [--mode ast|typed] [--rules a,b] [--extra-plugin pkg] [--eslint-rule r1,r2] [--filter r1,r2] [--samples 5] [--concurrency 4]\n"
    );
    process.exitCode = 1;
    return;
  }
  const externalConfig = await prepareExternalEslint(options);
  const stats = {
    filesByRole: new Map(),
    hits: new Map(),
    samples: new Map(),
    seenRules: new Set(),
    qualified: [],
    incomplete: [],
  };
  const workDir = mkdtempSync(join(tmpdir(), "antidrift-corpus-"));
  try {
    const useEslintWorkers =
      options.mode === "typed" ||
      externalConfig.plugins.length > 0 ||
      Object.keys(externalConfig.externalRuleConfig).length > 0;
    if (!useEslintWorkers) {
      runAstOxlintTargets(targets, options, externalConfig, workDir, stats);
    } else {
      await runEslintTargets(targets, options, externalConfig, workDir, stats);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  process.stdout.write(formatReport(stats, options, externalConfig));
}

await main();
