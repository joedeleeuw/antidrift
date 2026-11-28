import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { isFsReadError } from "../shared/fs-errors.js";
import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import { isTestFile } from "../shared/scope.js";
import { packageOwner } from "./package-owner.js";

const DEFAULT_LAYERS = [
  {
    name: "contracts",
    pattern: /^(?:types|contracts|domain|schemas|shared)$/u,
  },
  {
    name: "core",
    pattern: /^(?:lib|utils|services|data|stores|state|runtime)$/u,
  },
  { name: "components", pattern: /^(?:components|ui|widgets|primitives)$/u },
  { name: "screens", pattern: /^(?:screens|pages|views|routes|surfaces)$/u },
  { name: "app", pattern: /^(?:app|entrypoints)$/u },
];

const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"];
const PLATFORM_SUFFIX_RE = /\.(ios|android|native|web|electron)$/u;
const JSX_EXT_RE = /\.[cm]?[jt]sx$/u;
const DATA_HOOK_IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/gu;
const QUERY_HOOK_NAME_RE =
  /^use(?:[A-Z]\w*)?(?:Query|Queries|PaginatedQuery|InfiniteQuery|SWR|Subscription|Store|Selector|AtomValue|LiveQuery|LoaderData)$|^use(?:List|Get|Fetch|Load|Read|Find|Watch|Subscribe)[A-Z]\w*$/u;
const siblingHookCache = new Map();

function compileLayers(configured) {
  if (!Array.isArray(configured) || configured.length === 0) {
    return DEFAULT_LAYERS;
  }
  return configured.map((entry) => ({
    name: entry.name,
    pattern: new RegExp(entry.pattern, "u"),
  }));
}

function layerOfFile(filePath, packageDir, layers) {
  const rel = relative(packageDir, filePath).replaceAll("\\", "/");
  const segments = rel.split("/").filter(Boolean);
  const start = segments[0] === "src" ? 1 : 0;
  const dirSegments = segments.slice(start, -1);
  for (let idx = dirSegments.length - 1; idx >= 0; idx -= 1) {
    const segment = dirSegments[idx];
    for (let tier = 0; tier < layers.length; tier += 1) {
      if (layers[tier].pattern.test(segment)) {
        return { tier, name: layers[tier].name };
      }
    }
  }
  return null;
}

function resolveRelativeTarget(fromFile, specifier) {
  if (!specifier || !specifier.startsWith(".")) return null;
  const raw = resolve(dirname(fromFile), specifier);
  const withoutExt = raw.replace(/\.[cm]?[jt]sx?$/u, "");
  for (const ext of SOURCE_EXTS) {
    const candidate = `${withoutExt}${ext}`;
    if (existsSync(candidate)) return candidate;
  }
  for (const ext of SOURCE_EXTS) {
    const idx = resolve(raw, `index${ext}`);
    if (existsSync(idx)) return idx;
  }
  return null;
}

function extractDataHooksFromFile(filePath) {
  if (siblingHookCache.has(filePath)) return siblingHookCache.get(filePath);
  const hooks = new Set();
  try {
    const text = readFileSync(filePath, "utf8");
    for (const match of text.matchAll(DATA_HOOK_IMPORT_RE)) {
      const names = match[1]
        .split(",")
        .map((part) => part.trim().split(/\s+as\s+/u)[0]);
      for (const name of names) {
        if (QUERY_HOOK_NAME_RE.test(name)) hooks.add(name);
      }
    }
  } catch (cause) {
    if (isFsReadError(cause)) return hooks;
    throw cause;
  }
  siblingHookCache.set(filePath, hooks);
  return hooks;
}

function findPlatformSibling(filePath) {
  const ext = extname(filePath);
  const stem = basename(filePath, ext);
  const dir = dirname(filePath);
  if (PLATFORM_SUFFIX_RE.test(stem)) {
    const base = resolve(dir, `${stem.replace(PLATFORM_SUFFIX_RE, "")}${ext}`);
    return existsSync(base) ? base : null;
  }
  for (const suffix of [".ios", ".native", ".web", ".electron"]) {
    const candidate = resolve(dir, `${stem}${suffix}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function checkPlatformSiblingHooks(programNode, filename, context) {
  const ext = extname(filename);
  const stem = basename(filename, ext);
  if (!PLATFORM_SUFFIX_RE.test(stem)) return;
  const baseSibling = findPlatformSibling(filename);
  if (!baseSibling) return;
  const ownHooks = extractDataHooksFromFile(filename);
  const baseHooks = extractDataHooksFromFile(baseSibling);
  if (ownHooks.size === 0 || baseHooks.size === 0) return;
  const ownKey = [...ownHooks].toSorted().join(",");
  const baseKey = [...baseHooks].toSorted().join(",");
  if (ownKey !== baseKey) {
    context.report({
      node: programNode,
      message: `Platform fork '${basename(filename)}' imports divergent reactive data hooks (${ownKey}) from sibling '${basename(baseSibling)}' (${baseKey}); keep data orchestration in one shared hook and limit platform forks to view chrome.`,
    });
  }
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce intra-package architectural layer monotonicity (contracts -> core -> components -> screens -> app), prevent non-JSX core modules from importing `.tsx`, and keep sibling platform forks aligned on data hooks.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          layers: {
            type: "array",
            items: {
              type: "object",
              required: ["name", "pattern"],
              additionalProperties: false,
              properties: {
                name: { type: "string", minLength: 1 },
                pattern: { type: "string", minLength: 1 },
              },
            },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const filename = ruleFilename(context);
    if (
      !isRuleFile(context) ||
      isTestFile(filename) ||
      !filename.startsWith("/")
    ) {
      return {};
    }
    const owner = packageOwner(filename);
    if (!owner) return {};
    const layers = compileLayers(context.options[0]?.layers);
    const currentLayer = layerOfFile(filename, owner.directory, layers);
    const currentIsJsx = JSX_EXT_RE.test(filename);

    function checkSpecifier(node, specifier) {
      if (typeof specifier !== "string") return;
      const target = resolveRelativeTarget(filename, specifier);
      if (!target) return;
      const targetOwner = packageOwner(target);
      if (targetOwner?.directory !== owner.directory) return;
      const targetLayer = layerOfFile(target, owner.directory, layers);
      if (currentLayer && targetLayer && targetLayer.tier > currentLayer.tier) {
        context.report({
          node,
          message: `Layer inversion: '${currentLayer.name}' module imports higher-tier '${targetLayer.name}' module ('${specifier}'); move shared logic downward into '${currentLayer.name}' or contracts.`,
        });
        return;
      }
      if (
        !currentIsJsx &&
        currentLayer &&
        currentLayer.tier <= 1 &&
        JSX_EXT_RE.test(target)
      ) {
        context.report({
          node,
          message: `Non-JSX '${currentLayer.name}' module imports TSX UI module '${specifier}'; keep UI components out of core/contract layers.`,
        });
      }
    }

    return {
      Program(node) {
        checkPlatformSiblingHooks(node, filename, context);
      },
      ImportDeclaration(node) {
        checkSpecifier(node.source, node.source?.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSpecifier(node.source, node.source.value);
      },
      ExportAllDeclaration(node) {
        checkSpecifier(node.source, node.source?.value);
      },
      ImportExpression(node) {
        if (node.source?.type === "Literal") {
          checkSpecifier(node.source, node.source.value);
        }
      },
    };
  },
};
