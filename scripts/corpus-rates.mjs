import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";

import { createEslintConfig, createOxlintConfig, rules } from "../src/index.js";
import { isFsReadError } from "../src/oxlint-plugin/shared/fs-errors.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const OXLINT_BIN = resolve(REPO_ROOT, "node_modules/.bin/oxlint");
const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|integration|smoke|fixtures?|examples?|benchmarks?)\/|(?:^|\/)smoke-[^/]+\.[cm]?[jt]sx?$|\.(?:test|spec|e2e|stories|bench)\.[cm]?[jt]sx?$/iu;
const TS_FILE_RE = /\.[cm]?tsx?$/u;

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
  "--filter": (options, next) => {
    options.repoFilter = new Set(next.split(",").filter(Boolean));
  },
  "--samples": (options, next) => {
    options.samples = Number.parseInt(next, 10) || 0;
  },
  "--max-files": (options, next) => {
    options.maxFilesPerRepo = Number.parseInt(next, 10) || 0;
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
    repoFilter: null,
    samples: 5,
    includeTests: false,
    maxFilesPerRepo: 0,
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

function selectedRuleOverrides(ruleFilter) {
  if (!ruleFilter) return {};
  return Object.fromEntries(
    Object.keys(rules).map((slug) => [
      `antidrift/${slug}`,
      ruleFilter.has(slug) ? "error" : "off",
    ])
  );
}

function normalizeRuleId(code) {
  if (typeof code !== "string") return "";
  const oxlintMatch = /^antidrift\(([^)]+)\)$/u.exec(code);
  if (oxlintMatch) return oxlintMatch[1];
  return code.startsWith("antidrift/") ? code.slice("antidrift/".length) : "";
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

function scanRepoAst(target, relFiles, configFile, stats, sampleLimit) {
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
      const rule = normalizeRuleId(diagnostic.code);
      if (!rule) continue;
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

function createTypedEslint(repoDir, options) {
  return new ESLint({
    cwd: repoDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx,mts,cts}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: {
            projectService: true,
            tsconfigRootDir: repoDir,
            ecmaFeatures: { jsx: true },
          },
        },
      },
      createEslintConfig({
        files: ["**/*.{ts,tsx,mts,cts}"],
        typedOnly: !options.ruleFilter,
        presets: options.ruleFilter || options.presets === "all" ? ["all"] : [],
        rules: selectedRuleOverrides(options.ruleFilter),
      }),
    ],
  });
}

function recordTypedReports(target, fileReports, stats, sampleLimit) {
  let linted = 0;
  for (const report of fileReports) {
    if (report.fatalErrorCount > 0) continue;
    linted += 1;
    const rel = report.filePath.startsWith(target.dir)
      ? report.filePath.slice(target.dir.length + 1)
      : report.filePath;
    for (const diagnostic of report.messages) {
      const rule = normalizeRuleId(diagnostic.ruleId);
      if (!rule) continue;
      recordFinding(
        stats,
        target,
        {
          rule,
          file: rel,
          line: diagnostic.line ?? 0,
          message: diagnostic.message,
        },
        sampleLimit
      );
    }
  }
  return linted;
}

function hasAnyTsConfig(repoDir) {
  if (existsSync(join(repoDir, "tsconfig.json"))) return true;
  for (const container of ["packages", "apps", "src", "functions"]) {
    const dir = join(repoDir, container);
    if (!existsSync(dir)) continue;
    if (existsSync(join(dir, "tsconfig.json"))) return true;
    try {
      for (const entry of readdirSync(dir)) {
        if (existsSync(join(dir, entry, "tsconfig.json"))) return true;
      }
    } catch (cause) {
      if (isFsReadError(cause)) continue;
      throw cause;
    }
  }
  return false;
}

async function scanRepoTyped(target, relFiles, options, stats) {
  if (
    !hasAnyTsConfig(target.dir) ||
    !existsSync(join(target.dir, "node_modules"))
  ) {
    stats.incomplete.push(`${target.role}:${target.name}`);
    return false;
  }
  const eslint = createTypedEslint(target.dir, options);
  const batches = [];
  for (let start = 0; start < relFiles.length; start += 80) {
    batches.push(relFiles.slice(start, start + 80));
  }
  const fileReports = await batches.reduce(
    (chain, batch) =>
      chain.then(async (accumulated) => {
        try {
          const batchReports = await eslint.lintFiles(batch);
          return [...accumulated, ...batchReports];
        } catch (cause) {
          if (cause instanceof Error) return accumulated;
          throw cause;
        }
      }),
    Promise.resolve([])
  );
  const linted = recordTypedReports(
    target,
    fileReports,
    stats,
    options.samples
  );
  tsParser.clearCaches?.();
  stats.filesByRole.set(
    target.role,
    (stats.filesByRole.get(target.role) ?? 0) + linted
  );
  stats.qualified.push(`${target.role}:${target.name}(${linted})`);
  return true;
}

function describeScope(options) {
  if (options.ruleFilter) return `filtered (${options.ruleFilter.size} rules)`;
  return options.presets === "all" ? "all (71 rules)" : "core (57 rules)";
}

function formatReport(stats, options) {
  const roles = [...stats.filesByRole.keys()].toSorted();
  const lines = [
    `Mode: ${options.mode} | Scope: ${describeScope(options)} | Qualified repos: ${stats.qualified.length} | Incomplete: ${stats.incomplete.length}`,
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = resolveTargets(options);
  if (targets.length === 0) {
    process.stderr.write(
      "Usage: node scripts/corpus-rates.mjs --corpus <corpus.json> --root <dir> [--mode ast|typed] [--rules a,b] [--filter r1,r2] [--samples 5]\n"
    );
    process.exitCode = 1;
    return;
  }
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
    const configFile = join(workDir, "oxlint.config.json");
    writeFileSync(
      configFile,
      JSON.stringify(
        createOxlintConfig({
          pluginSpecifier: resolve(REPO_ROOT, "src/oxlint-plugin/index.js"),
          presets:
            options.ruleFilter || options.presets === "all" ? ["all"] : [],
          rules: selectedRuleOverrides(options.ruleFilter),
        }),
        null,
        2
      ),
      "utf8"
    );
    await targets.reduce(
      (chain, target) =>
        chain.then(async () => {
          const relFiles = listRepoTsFiles(target.dir, options);
          if (relFiles.length === 0) return;
          if (options.mode === "ast") {
            stats.filesByRole.set(
              target.role,
              (stats.filesByRole.get(target.role) ?? 0) + relFiles.length
            );
            stats.qualified.push(
              `${target.role}:${target.name}(${relFiles.length})`
            );
            scanRepoAst(target, relFiles, configFile, stats, options.samples);
          } else {
            await scanRepoTyped(target, relFiles, options, stats);
          }
        }),
      Promise.resolve()
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  process.stdout.write(formatReport(stats, options));
}

await main();
