import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { isFsReadError } from "./fs-errors.js";

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

export function astLiteralText(node) {
  if (node?.type === "TSLiteralType") return astLiteralText(node.literal);
  if (
    node?.type === "Literal" &&
    (typeof node.value === "string" || typeof node.value === "number")
  ) {
    return node.value;
  }
  if (
    node?.type === "UnaryExpression" &&
    node.operator === "-" &&
    typeof node.argument?.value === "number"
  ) {
    return -node.argument.value;
  }
  return null;
}

export function memberSet(literals) {
  if (literals.length === 0 || literals.includes(null)) return null;
  return JSON.stringify(
    [...new Set(literals.map((literal) => JSON.stringify(literal)))].toSorted()
  );
}

function unwrapParensAndSatisfies(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSSatisfiesExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function isConstAssertion(node) {
  if (node?.type !== "TSAsExpression" && node?.type !== "TSTypeAssertion") {
    return false;
  }
  const ann = node.typeAnnotation;
  return (
    ann?.type === "TSTypeReference" &&
    ann.typeName?.type === "Identifier" &&
    ann.typeName.name === "const"
  );
}

function astArrayMembers(initializer) {
  const outer = unwrapParensAndSatisfies(initializer);
  if (!isConstAssertion(outer)) return null;
  const inner = unwrapParensAndSatisfies(outer.expression);
  if (inner?.type !== "ArrayExpression") return null;
  return memberSet(inner.elements.map((element) => astLiteralText(element)));
}

function recordConstStatement(statement, bindings, exports) {
  const isExported =
    statement.type === "ExportNamedDeclaration" &&
    statement.declaration?.type === "VariableDeclaration";
  let varDecl = null;
  if (isExported) {
    varDecl = statement.declaration;
  } else if (statement.type === "VariableDeclaration") {
    varDecl = statement;
  }
  if (!varDecl || varDecl.kind !== "const") return;
  for (const declaration of varDecl.declarations) {
    if (declaration.id?.type !== "Identifier") continue;
    const members = astArrayMembers(declaration.init);
    if (!members) continue;
    bindings.set(declaration.id.name, members);
    if (isExported) {
      exports.set(declaration.id.name, declaration.id.name);
    }
  }
}

function recordNamedExportStatement(statement, exports) {
  if (
    statement.type !== "ExportNamedDeclaration" ||
    statement.source ||
    statement.exportKind === "type"
  ) {
    return;
  }
  for (const specifier of statement.specifiers ?? []) {
    if (
      specifier.exportKind === "type" ||
      specifier.local?.type !== "Identifier"
    ) {
      continue;
    }
    const exportedName = specifier.exported?.name ?? specifier.exported?.value;
    if (typeof exportedName === "string") {
      exports.set(exportedName, specifier.local.name);
    }
  }
}

export function exportedArraysFromProgram(programNode) {
  const bindings = new Map();
  const exports = new Map();

  for (const statement of programNode?.body ?? []) {
    recordConstStatement(statement, bindings, exports);
    recordNamedExportStatement(statement, exports);
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "Identifier"
    ) {
      exports.set("default", statement.declaration.name);
    }
  }

  return [...exports].flatMap(([name, local]) => {
    const members = bindings.get(local);
    return members ? [{ name, local, members }] : [];
  });
}

function stripCommentsPreserveStrings(text) {
  return text.replaceAll(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
    (_full, strLiteral) => strLiteral ?? ""
  );
}

function unescapeStringLiteral(quoted) {
  const inner = quoted.slice(1, -1);
  return inner.replaceAll(/\\(.)/gu, (_m, ch) => {
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    if (ch === "t") return "\t";
    return ch;
  });
}

function parseSingleElementToken(token) {
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    return unescapeStringLiteral(token);
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(token)) {
    return Number(token);
  }
  return null;
}

function parseArrayElementTokens(rawInner) {
  const tokenRegex =
    /\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s]+)\s*(?:,|$)/gu;
  const literals = [];
  let consumed = 0;
  for (const match of rawInner.matchAll(tokenRegex)) {
    if (match.index !== consumed) return [null];
    consumed = match.index + match[0].length;
    literals.push(parseSingleElementToken(match[1]));
  }
  if (rawInner.slice(consumed).trim().length > 0) return [null];
  return literals;
}

function recordRegexArrayMatches(cleaned, pattern, bindings, exports) {
  for (const match of cleaned.matchAll(pattern)) {
    const isExported = Boolean(match[1]);
    const localName = match[2];
    const members = memberSet(parseArrayElementTokens(match[3] ?? match[4]));
    if (!members) continue;
    bindings.set(localName, members);
    if (isExported) {
      exports.set(localName, localName);
    }
  }
}

const CONST_ARRAY_REGEX =
  /(?:^|[;\n])\s*(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=\s*\(*\s*\[([\s\S]*?)\]\s*\)*\s*as\s+const\b/gu;
const SCHEMA_ENUM_REGEX =
  /(?:^|[;\n])\s*(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=\s*(?:(?:z\.enum|v\.picklist)\(\s*\[([\s\S]*?)\]\s*\)|Schema\.Literal\(\s*([\s\S]*?)\s*\))/gu;
const NAMED_EXPORT_REGEX = /(?:^|[;\n])\s*export\s*\{([^}]+)\}(?!\s*from\b)/gu;
const DEFAULT_EXPORT_REGEX =
  /(?:^|[;\n])\s*export\s+default\s+([A-Za-z_$][\w$]*)\b/gu;

function exportedArrays(text) {
  const cleaned = stripCommentsPreserveStrings(text);
  const bindings = new Map();
  const exports = new Map();

  recordRegexArrayMatches(cleaned, CONST_ARRAY_REGEX, bindings, exports);
  recordRegexArrayMatches(cleaned, SCHEMA_ENUM_REGEX, bindings, exports);

  for (const match of cleaned.matchAll(NAMED_EXPORT_REGEX)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const asMatch = trimmed.match(
        /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/u
      );
      if (asMatch) {
        const local = asMatch[1];
        exports.set(asMatch[2] ?? local, local);
      }
    }
  }

  for (const match of cleaned.matchAll(DEFAULT_EXPORT_REGEX)) {
    exports.set("default", match[1]);
  }

  return [...exports].flatMap(([name, local]) => {
    const members = bindings.get(local);
    return members ? [{ name, local, members }] : [];
  });
}

function isFile(candidate) {
  try {
    return (
      !candidate.endsWith(".d.ts") &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    );
  } catch (cause) {
    if (isFsReadError(cause)) return false;
    throw cause;
  }
}

function probeSourceFile(basePath) {
  if (isFile(basePath)) return basePath;
  const ext = extname(basePath);
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    const stem = basePath.slice(0, -ext.length);
    for (const tsExt of [".ts", ".tsx", ".mts", ".cts"]) {
      if (isFile(stem + tsExt)) return stem + tsExt;
    }
  }
  for (const candidateExt of SOURCE_EXTENSIONS) {
    if (isFile(basePath + candidateExt)) return basePath + candidateExt;
  }
  for (const candidateExt of SOURCE_EXTENSIONS) {
    const indexCandidate = join(basePath, `index${candidateExt}`);
    if (isFile(indexCandidate)) return indexCandidate;
  }
  return null;
}

const workspacePackagesCache = new Map();

function findWorkspaceRoot(startDir) {
  let currentDir = startDir;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      existsSync(join(currentDir, "pnpm-workspace.yaml")) ||
      existsSync(join(currentDir, "packages"))
    ) {
      return currentDir;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  return null;
}

function loadWorkspacePackages(workspaceRoot) {
  if (workspacePackagesCache.has(workspaceRoot)) {
    return workspacePackagesCache.get(workspaceRoot);
  }
  const packageMap = new Map();
  const packagesDir = join(workspaceRoot, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = join(packagesDir, entry.name);
      const manifestPath = join(pkgDir, "package.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        if (typeof manifest.name === "string") {
          packageMap.set(manifest.name, { dir: pkgDir, manifest });
        }
      } catch (cause) {
        if (cause instanceof SyntaxError || isFsReadError(cause)) continue;
        throw cause;
      }
    }
  }
  workspacePackagesCache.set(workspaceRoot, packageMap);
  return packageMap;
}

function resolvePackageExportTarget(exportTarget, subpath) {
  if (typeof exportTarget === "string") {
    return exportTarget.replaceAll("*", () => subpath);
  }
  if (exportTarget && typeof exportTarget === "object") {
    for (const key of ["types", "import", "default", "source"]) {
      const target = resolvePackageExportTarget(exportTarget[key], subpath);
      if (target) return target;
    }
  }
  return null;
}

function matchWildcardExport(exportsMap, dir, normalizedKey) {
  for (const [pattern, target] of Object.entries(exportsMap)) {
    if (!pattern.includes("*")) continue;
    const [prefix, suffix] = pattern.split("*");
    if (!normalizedKey.startsWith(prefix) || !normalizedKey.endsWith(suffix)) {
      continue;
    }
    const wildcard = normalizedKey.slice(
      prefix.length,
      normalizedKey.length - suffix.length
    );
    const mapped = resolvePackageExportTarget(target, wildcard);
    const probed = mapped ? probeSourceFile(join(dir, mapped)) : null;
    if (probed) return probed;
  }
  return null;
}

function resolveFromExportsMap(exportsMap, dir, subpath) {
  if (!exportsMap || typeof exportsMap !== "object") return null;
  const exactKey = subpath ? `./${subpath}` : ".";
  const direct = resolvePackageExportTarget(exportsMap[exactKey], "");
  if (direct) {
    const probed = probeSourceFile(join(dir, direct));
    if (probed) return probed;
  }
  return matchWildcardExport(exportsMap, dir, exactKey);
}

function resolveWorkspacePackageSpecifier(fromDir, specifier) {
  const workspaceRoot = findWorkspaceRoot(fromDir);
  if (!workspaceRoot) return null;
  const packageMap = loadWorkspacePackages(workspaceRoot);
  for (const [pkgName, { dir, manifest }] of packageMap) {
    if (specifier !== pkgName && !specifier.startsWith(`${pkgName}/`)) continue;
    const subpath =
      specifier === pkgName ? "" : specifier.slice(pkgName.length + 1);
    const exported = resolveFromExportsMap(manifest.exports, dir, subpath);
    if (exported) return exported;
    const fallback = subpath
      ? (probeSourceFile(join(dir, "src", subpath)) ??
        probeSourceFile(join(dir, subpath)))
      : (probeSourceFile(join(dir, "src/index")) ??
        probeSourceFile(join(dir, "index")));
    if (fallback) return fallback;
  }
  return null;
}

function resolveSpecifierPath(filename, specifier) {
  const fromDir = dirname(filename);
  if (specifier.startsWith(".")) {
    return probeSourceFile(resolve(fromDir, specifier));
  }
  if (isAbsolute(specifier)) {
    return probeSourceFile(specifier);
  }
  if (
    specifier.startsWith("#/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("~/")
  ) {
    const subpath = specifier.slice(2);
    let currentDir = fromDir;
    while (true) {
      const candidate = probeSourceFile(join(currentDir, "src", subpath));
      if (candidate) return candidate;
      const rootCandidate = probeSourceFile(join(currentDir, subpath));
      if (rootCandidate) return rootCandidate;
      const parentDir = dirname(currentDir);
      if (parentDir === currentDir) break;
      currentDir = parentDir;
    }
    return null;
  }
  return resolveWorkspacePackageSpecifier(fromDir, specifier);
}

export function importedArrays(filename, specifier, cache) {
  if (typeof filename !== "string" || typeof specifier !== "string") return [];
  const target = resolveSpecifierPath(filename, specifier);
  if (!target) return [];
  if (cache.has(target)) return cache.get(target);
  const text = readFileSync(target, "utf8");
  const arrays = exportedArrays(text);
  cache.set(target, arrays);
  return arrays;
}

const statusOwnerFileCache = new Map();

export function resolveOwnerStatusValues(statusName, entry) {
  if (Array.isArray(entry?.values)) {
    return entry.values.filter((literal) => typeof literal === "string");
  }
  const owner = entry?.owner;
  if (typeof owner !== "string" || owner.length === 0) return [];
  const target = probeSourceFile(
    isAbsolute(owner) ? owner : resolve(process.cwd(), owner)
  );
  if (!target) return [];
  let arrays = statusOwnerFileCache.get(target);
  if (!arrays) {
    arrays = exportedArrays(readFileSync(target, "utf8"));
    statusOwnerFileCache.set(target, arrays);
  }
  const camel = statusName.charAt(0).toLowerCase() + statusName.slice(1);
  const candidates =
    typeof entry?.export === "string"
      ? [entry.export]
      : [
          `${camel}Literals`,
          `${camel}Values`,
          `${camel}Schema`,
          camel,
          statusName,
        ];
  const matched = arrays.find((exportedArray) =>
    candidates.includes(exportedArray.name)
  );
  if (!matched) return [];
  return JSON.parse(matched.members)
    .map((serialized) => JSON.parse(serialized))
    .filter((literal) => typeof literal === "string");
}
