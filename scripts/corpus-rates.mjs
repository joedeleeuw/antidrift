import { execFileSync, spawn } from "node:child_process";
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
const SCRIPT_PATH = resolve(import.meta.dirname, "corpus-rates.mjs");
const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|integration|smoke|fixtures?|examples?|benchmarks?)\/|(?:^|\/)smoke-[^/]+\.[cm]?[jt]sx?$|\.(?:test|spec|e2e|stories|bench)\.[cm]?[jt]sx?$/iu;
const TS_FILE_RE = /\.[cm]?tsx?$/u;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next"]);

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
  "--concurrency": (options, next) => {
    options.concurrency = Math.max(1, Number.parseInt(next, 10) || 4);
  },
  "--typed-worker": (options, next) => {
    options.typedWorkerPayload = next;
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
    concurrency: 4,
    typedWorkerPayload: null,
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

async function runTypedWorker(payloadPath) {
  const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
  const options = {
    presets: payload.presets,
    ruleFilter: payload.ruleFilter ? new Set(payload.ruleFilter) : null,
  };
  const eslint = createTypedEslint(payload.dir, options);
  const batches = [];
  for (let start = 0; start < payload.relFiles.length; start += 80) {
    batches.push(payload.relFiles.slice(start, start + 80));
  }
  const findings = [];
  let linted = 0;
  await batches.reduce(
    (chain, batch) =>
      chain.then(async () => {
        let batchReports;
        try {
          batchReports = await eslint.lintFiles(batch);
        } catch (cause) {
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
  writeFileSync(
    payload.outputPath,
    JSON.stringify({ linted, findings }),
    "utf8"
  );
}

function spawnTypedWorker(target, relFiles, options, workDir, index) {
  const payloadPath = join(workDir, `worker-${index}.in.json`);
  const outputPath = join(workDir, `worker-${index}.out.json`);
  writeFileSync(
    payloadPath,
    JSON.stringify({
      name: target.name,
      dir: target.dir,
      presets: options.presets,
      ruleFilter: options.ruleFilter ? [...options.ruleFilter] : null,
      relFiles,
      outputPath,
    }),
    "utf8"
  );
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=6144", SCRIPT_PATH, "--typed-worker", payloadPath],
      { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => {
      if (code !== 0 || !existsSync(outputPath)) {
        process.stderr.write(
          `[typed] ${target.role}:${target.name} FAILED (exit ${String(code)})${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}\n`
        );
        resolvePromise(null);
        return;
      }
      const parsed = JSON.parse(readFileSync(outputPath, "utf8"));
      process.stderr.write(
        `[typed] ${target.role}:${target.name} -> ${parsed.linted} files, ${parsed.findings.length} hits\n`
      );
      resolvePromise(parsed);
    });
  });
}

async function runTypedTargets(targets, options, workDir, stats) {
  const runnable = [];
  for (const target of targets) {
    const relFiles = listRepoTsFiles(target.dir, options);
    if (relFiles.length === 0) continue;
    if (
      !hasAnyTsConfig(target.dir) ||
      !existsSync(join(target.dir, "node_modules"))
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
    const workerReport = await spawnTypedWorker(
      target,
      relFiles,
      options,
      workDir,
      idx
    );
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
  if (options.typedWorkerPayload) {
    await runTypedWorker(options.typedWorkerPayload);
    return;
  }
  const targets = resolveTargets(options);
  if (targets.length === 0) {
    process.stderr.write(
      "Usage: node scripts/corpus-rates.mjs --corpus <corpus.json> --root <dir> [--mode ast|typed] [--rules a,b] [--filter r1,r2] [--samples 5] [--concurrency 4]\n"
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
    if (options.mode === "ast") {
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
      for (const target of targets) {
        const relFiles = listRepoTsFiles(target.dir, options);
        if (relFiles.length === 0) continue;
        stats.filesByRole.set(
          target.role,
          (stats.filesByRole.get(target.role) ?? 0) + relFiles.length
        );
        stats.qualified.push(
          `${target.role}:${target.name}(${relFiles.length})`
        );
        scanRepoAst(target, relFiles, configFile, stats, options.samples);
      }
    } else {
      await runTypedTargets(targets, options, workDir, stats);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  process.stdout.write(formatReport(stats, options));
}

await main();
