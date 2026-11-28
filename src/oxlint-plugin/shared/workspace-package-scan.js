import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isFsReadError } from "./fs-errors.js";
import { recordImplementedSeams } from "./implemented-seams.js";
import { isTestFile } from "./scope.js";
import { getTypeScript } from "./type-services.js";

export function contentSignature(text) {
  let hash = 2_166_136_261;
  for (let idx = 0; idx < text.length; idx += 1) {
    hash ^= text.charCodeAt(idx);
    hash = Math.imul(hash, 16_777_619);
  }
  return `${text.length}:${hash >>> 0}`;
}

export function createEmptyFileSnapshot(fileName, origin, astOnly) {
  return {
    fileName,
    origin,
    signature: "",
    astOnly,
    exportedOwners: [],
    unionOwners: [],
    unexportedUnions: [],
    scalarIdSchemas: new Map(),
    declaredNames: new Set(),
    implementedSeams: new Map(),
    callStats: new Map(),
    importCounts: new Map(),
    isEffectModule: false,
  };
}

export function isExported(ts, node) {
  const modifiers = ts.canHaveModifiers?.(node)
    ? ts.getModifiers?.(node)
    : node?.modifiers;
  return Boolean(
    modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function sortInlineObjectFields(rawText) {
  return rawText.replaceAll(/\{([^{}]+)\}/gu, (_match, body) => {
    const parts = body
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length < 2 || !parts.every((part) => part.includes(":"))) {
      return `{ ${parts.join("; ")} }`;
    }
    return `{ ${parts.toSorted().join("; ")} }`;
  });
}

export function normalizeTypeText(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.replaceAll(/\s+/gu, " ").trim();
  if (
    !trimmed ||
    trimmed === "any" ||
    trimmed === "unknown" ||
    trimmed === "never"
  ) {
    return null;
  }
  const normalizedObjects = sortInlineObjectFields(trimmed);
  if (!normalizedObjects.includes("|") || normalizedObjects.includes("{")) {
    return normalizedObjects;
  }
  const unionParts = normalizedObjects
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  return unionParts.length >= 2
    ? [...new Set(unionParts)].toSorted().join(" | ")
    : normalizedObjects;
}

export function extractAstMemberTypeText(member, sourceText) {
  const typeNode = member.type;
  if (typeof typeNode?.pos !== "number" || typeof typeNode?.end !== "number") {
    return null;
  }
  const rawSlice = sourceText
    .slice(typeNode.pos, typeNode.end)
    .replace(/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+/u, "")
    .trim();
  if (!rawSlice) return null;
  const withOptional =
    member.questionToken && !/\bundefined\b/u.test(rawSlice)
      ? `${rawSlice} | undefined`
      : rawSlice;
  return normalizeTypeText(withOptional);
}

function extractStringLiteralsFromArray(ts, arrayExpression) {
  if (!ts.isArrayLiteralExpression(arrayExpression)) return null;
  const literals = [];
  for (const element of arrayExpression.elements) {
    if (!ts.isStringLiteral(element)) return null;
    literals.push(element.text);
  }
  const unique = [...new Set(literals)].toSorted();
  return unique.length >= 2 && unique.length === literals.length
    ? unique
    : null;
}

export function extractStringLiteralsFromUnion(ts, typeNode) {
  let unwrapped = typeNode;
  while (ts.isParenthesizedTypeNode(unwrapped)) {
    unwrapped = unwrapped.type;
  }
  if (!ts.isUnionTypeNode(unwrapped)) return null;
  const literals = [];
  for (const constituentNode of unwrapped.types) {
    let constituent = constituentNode;
    while (ts.isParenthesizedTypeNode(constituent)) {
      constituent = constituent.type;
    }
    if (
      !ts.isLiteralTypeNode(constituent) ||
      !ts.isStringLiteral(constituent.literal)
    ) {
      return null;
    }
    literals.push(constituent.literal.text);
  }
  const unique = [...new Set(literals)].toSorted();
  return unique.length >= 2 && unique.length === literals.length
    ? unique
    : null;
}

function unwrapValueExpression(ts, expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function extractArrayLiteralsFromInit(ts, rawInit) {
  const init = unwrapValueExpression(ts, rawInit);
  if (!init) return null;
  if (ts.isAsExpression(init)) {
    const isConst =
      ts.isTypeReferenceNode(init.type) &&
      ts.isIdentifier(init.type.typeName) &&
      init.type.typeName.text === "const";
    return isConst
      ? extractStringLiteralsFromArray(
          ts,
          unwrapValueExpression(ts, init.expression)
        )
      : null;
  }
  let call = init;
  while (call && ts.isCallExpression(call)) {
    const callee = unwrapValueExpression(ts, call.expression);
    if (!callee || !ts.isPropertyAccessExpression(callee)) break;
    if (
      (callee.name.text === "enum" || callee.name.text === "picklist") &&
      call.arguments.length > 0
    ) {
      return extractStringLiteralsFromArray(
        ts,
        unwrapValueExpression(ts, call.arguments[0])
      );
    }
    call = unwrapValueExpression(ts, callee.expression);
  }
  return null;
}

function recordVariableDeclaredNames(ts, nameNode, snapshot) {
  if (ts.isIdentifier(nameNode)) {
    snapshot.declaredNames.add(nameNode.text);
    return;
  }
  if (ts.isObjectBindingPattern(nameNode)) {
    for (const element of nameNode.elements) {
      if (ts.isIdentifier(element.name)) {
        snapshot.declaredNames.add(element.name.text);
      }
    }
  }
}

const OBJECT_SCHEMA_METHOD =
  /^(?:object|strictObject|looseObject|Object|Struct)$/u;
const TABLE_CALL_NAME = /^(?:pgTable|sqliteTable|mysqlTable|defineTable)$/u;
const SCALAR_ID_SCHEMA_RE = /^([a-z][A-Za-z0-9]*)IdSchema$/u;

export function scalarIdFieldKeys(schemaName) {
  const match = SCALAR_ID_SCHEMA_RE.exec(schemaName);
  if (!match) return [];
  const camelStem = match[1];
  const snakeStem = camelStem.replaceAll(/([A-Z])/gu, "_$1").toLowerCase();
  return [...new Set([`${camelStem}Id`, `${snakeStem}_id`])];
}

function extractObjectLiteralKeys(ts, objectNode) {
  if (!objectNode || !ts.isObjectLiteralExpression(objectNode)) return null;
  const keys = [];
  for (const prop of objectNode.properties) {
    if (ts.isSpreadAssignment(prop)) return null;
    const key = prop.name?.text;
    if (typeof key !== "string" || key.startsWith("__")) return null;
    keys.push(key);
  }
  const unique = [...new Set(keys)].toSorted();
  return unique.length >= 2 && unique.length <= 40 ? unique : null;
}

function extractSchemaObjectFieldsFromInit(ts, rawInit) {
  let call = unwrapValueExpression(ts, rawInit);
  while (call && ts.isCallExpression(call)) {
    const callee = unwrapValueExpression(ts, call.expression);
    if (
      callee &&
      ts.isPropertyAccessExpression(callee) &&
      OBJECT_SCHEMA_METHOD.test(callee.name.text) &&
      call.arguments.length >= 1
    ) {
      return extractObjectLiteralKeys(
        ts,
        unwrapValueExpression(ts, call.arguments[0])
      );
    }
    if (
      callee &&
      ts.isIdentifier(callee) &&
      TABLE_CALL_NAME.test(callee.text) &&
      call.arguments.length >= 1
    ) {
      const colArg =
        callee.text === "defineTable" ? call.arguments[0] : call.arguments[1];
      return extractObjectLiteralKeys(ts, unwrapValueExpression(ts, colArg));
    }
    if (!callee || !ts.isPropertyAccessExpression(callee)) break;
    call = unwrapValueExpression(ts, callee.expression);
  }
  return null;
}

function extractTableCatalogEntries(ts, rawInit) {
  const init = unwrapValueExpression(ts, rawInit);
  if (!init || !ts.isObjectLiteralExpression(init)) return [];
  const tables = [];
  for (const prop of init.properties) {
    const tableName = prop.name?.text;
    const tableSpec = ts.isPropertyAssignment(prop)
      ? unwrapValueExpression(ts, prop.initializer)
      : null;
    if (!tableName || !tableSpec || !ts.isObjectLiteralExpression(tableSpec)) {
      continue;
    }
    const columnsProp = tableSpec.properties.find(
      (entry) =>
        ts.isPropertyAssignment(entry) && entry.name?.text === "columns"
    );
    const cols = columnsProp
      ? extractObjectLiteralKeys(
          ts,
          unwrapValueExpression(ts, columnsProp.initializer)
        )
      : null;
    if (cols) tables.push({ name: tableName, fields: cols });
  }
  return tables;
}

function extractInterfaceOrLiteralShape(ts, members, sourceText) {
  if (!Array.isArray(members) || members.length < 2 || members.length > 40) {
    return null;
  }
  const propTypes = new Map();
  let allTyped = Boolean(sourceText);
  for (const member of members) {
    if (!ts.isPropertySignature(member)) return null;
    const key = member.name?.text;
    if (typeof key !== "string" || key.startsWith("__") || propTypes.has(key)) {
      return null;
    }
    const typeText = allTyped
      ? extractAstMemberTypeText(member, sourceText)
      : null;
    if (!typeText) allTyped = false;
    propTypes.set(key, typeText);
  }
  const fields = [...propTypes.keys()].toSorted();
  return fields.length >= 2
    ? { fields, propTypes: allTyped ? propTypes : null }
    : null;
}

function pushExportedOwner(snapshot, ownerMeta, fields, propTypes = null) {
  snapshot.exportedOwners.push({
    ...ownerMeta,
    fields,
    fieldSet: new Set(fields),
    fieldKey: fields.join(","),
    propTypes,
  });
}

function indexVariableDeclaration(decl, exported, context) {
  if (!decl.name) return;
  const { ts, fileName, packagePriority, snapshot } = context;
  const init = unwrapValueExpression(ts, decl.initializer);
  const name = ts.isIdentifier(decl.name) ? decl.name.text : null;
  if (!exported) {
    const localLiterals =
      name && init ? extractArrayLiteralsFromInit(ts, init) : null;
    if (localLiterals && localLiterals.length >= 3) {
      snapshot.unexportedUnions.push({
        name,
        fileName,
        unionKey: localLiterals.join("|"),
      });
    }
    return;
  }
  recordVariableDeclaredNames(ts, decl.name, snapshot);
  if (!name || !init) return;
  const literals = extractArrayLiteralsFromInit(ts, init);
  if (literals) {
    snapshot.unionOwners.push({
      name,
      fileName,
      origin: "package",
      priority: packagePriority,
      literals,
      unionKey: literals.join("|"),
    });
  }
  for (const fieldKey of scalarIdFieldKeys(name)) {
    snapshot.scalarIdSchemas.set(fieldKey, {
      name,
      fileName,
      priority: packagePriority,
    });
  }
  const objectFields = extractSchemaObjectFieldsFromInit(ts, init);
  if (objectFields) {
    pushExportedOwner(
      snapshot,
      { name, fileName, origin: "package", priority: packagePriority },
      objectFields
    );
  }
  for (const table of extractTableCatalogEntries(ts, init)) {
    pushExportedOwner(
      snapshot,
      {
        name: table.name,
        fileName,
        origin: "package",
        priority: packagePriority,
        kind: "table",
      },
      table.fields
    );
  }
}

function indexClassDeclaration(statement, exported, context) {
  const { ts, snapshot } = context;
  if (exported && statement.name && ts.isIdentifier(statement.name)) {
    snapshot.declaredNames.add(statement.name.text);
  }
}

function indexTypeAliasDeclaration(statement, exported, context) {
  const { ts, fileName, packagePriority, snapshot } = context;
  const name = statement.name?.text;
  if (!name) return;
  const literals = extractStringLiteralsFromUnion(ts, statement.type);
  if (!exported) {
    if (literals && literals.length >= 3) {
      snapshot.unexportedUnions.push({
        name,
        fileName,
        unionKey: literals.join("|"),
      });
    }
    return;
  }
  snapshot.declaredNames.add(name);
  if (literals) {
    snapshot.unionOwners.push({
      name,
      fileName,
      origin: "package",
      priority: packagePriority,
      literals,
      unionKey: literals.join("|"),
    });
    return;
  }
  const shape = ts.isTypeLiteralNode(statement.type)
    ? extractInterfaceOrLiteralShape(
        ts,
        statement.type.members,
        context.sourceText
      )
    : null;
  if (shape) {
    pushExportedOwner(
      snapshot,
      { name, fileName, origin: "package", priority: packagePriority },
      shape.fields,
      shape.propTypes
    );
  }
}

function indexInterfaceDeclaration(statement, context) {
  const { ts, fileName, packagePriority, snapshot } = context;
  snapshot.declaredNames.add(statement.name.text);
  const shape = extractInterfaceOrLiteralShape(
    ts,
    statement.members,
    context.sourceText
  );
  if (shape) {
    pushExportedOwner(
      snapshot,
      {
        name: statement.name.text,
        fileName,
        origin: "package",
        priority: packagePriority,
      },
      shape.fields,
      shape.propTypes
    );
  }
}

function indexStatement(statement, context) {
  const { ts, snapshot } = context;
  if (ts.isExportDeclaration(statement)) {
    for (const element of statement.exportClause?.elements ?? []) {
      if (element.name?.text) {
        snapshot.declaredNames.add(element.name.text);
      }
    }
    return;
  }

  const exported = isExported(ts, statement);

  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList?.declarations ?? []) {
      indexVariableDeclaration(decl, exported, context);
    }
    return;
  }

  if (ts.isTypeAliasDeclaration(statement)) {
    indexTypeAliasDeclaration(statement, exported, context);
    return;
  }

  if (ts.isClassDeclaration(statement)) {
    indexClassDeclaration(statement, exported, context);
    return;
  }

  if (!exported) return;

  if (ts.isModuleDeclaration(statement) && statement.body) {
    if (ts.isModuleBlock(statement.body)) {
      for (const inner of statement.body.statements) {
        indexStatement(inner, context);
      }
    }
    return;
  }

  if (ts.isInterfaceDeclaration(statement) && statement.name) {
    indexInterfaceDeclaration(statement, context);
    return;
  }

  if (ts.isFunctionDeclaration(statement) || ts.isEnumDeclaration(statement)) {
    if (statement.name && ts.isIdentifier(statement.name)) {
      snapshot.declaredNames.add(statement.name.text);
    }
  }
}

function recordFileImplementedSeams(tsNode, snapshot, ts) {
  recordImplementedSeams(tsNode, null, snapshot, ts);
  tsNode.forEachChild((child) =>
    recordFileImplementedSeams(child, snapshot, ts)
  );
}

export function buildUnloadedPackageSnapshot(fileName, text, packagePriority) {
  const snapshot = createEmptyFileSnapshot(fileName, "package", true);
  snapshot.signature = contentSignature(text);
  const ts = getTypeScript(dirname(fileName));
  if (!ts) return snapshot;

  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true
  );

  const context = {
    ts,
    fileName,
    sourceText: text,
    packagePriority,
    snapshot,
  };

  for (const statement of sourceFile.statements ?? []) {
    indexStatement(statement, context);
  }
  if (!isTestFile(fileName)) {
    recordFileImplementedSeams(sourceFile, snapshot, ts);
  }

  return snapshot;
}

function collectPackageTsFiles(dirPath, depth, collectedFiles) {
  if (depth > 5 || !existsSync(dirPath)) return;
  let entries = [];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch (cause) {
    if (isFsReadError(cause)) return;
    throw cause;
  }
  for (const entry of entries) {
    if (
      entry.name.startsWith(".") ||
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "build" ||
      entry.name === "coverage"
    ) {
      continue;
    }
    const fullPath = join(dirPath, entry.name).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      collectPackageTsFiles(fullPath, depth + 1, collectedFiles);
    } else if (
      entry.isFile() &&
      /\.[cm]?tsx?$/u.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !isTestFile(fullPath)
    ) {
      collectedFiles.push(fullPath);
    }
  }
}

export function syncUnloadedWorkspacePackages(workspaceState, packagePriority) {
  if (!workspaceState.packageFiles) {
    workspaceState.packageFiles = [];
    for (const subdir of ["packages", "apps"]) {
      const dir = join(workspaceState.root, subdir);
      if (existsSync(dir)) {
        collectPackageTsFiles(dir, 0, workspaceState.packageFiles);
      }
    }
  }
  if (workspaceState.packageFiles.length === 0) return false;
  let changed = false;
  for (const fileName of workspaceState.packageFiles) {
    const existing = workspaceState.fileSnapshots.get(fileName);
    if (existing && !existing.astOnly) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(fileName).mtimeMs;
    } catch (cause) {
      if (!isFsReadError(cause)) throw cause;
      if (existing) {
        workspaceState.fileSnapshots.delete(fileName);
        changed = true;
      }
      continue;
    }
    if (existing && existing.mtimeMs === mtimeMs) continue;
    try {
      const text = readFileSync(fileName, "utf8");
      const snapshot = buildUnloadedPackageSnapshot(
        fileName,
        text,
        packagePriority
      );
      snapshot.mtimeMs = mtimeMs;
      workspaceState.fileSnapshots.set(fileName, snapshot);
      changed = true;
    } catch (cause) {
      if (isFsReadError(cause)) continue;
      throw cause;
    }
  }
  return changed;
}

export function resolveWorkspaceRoot(program) {
  const startDir = (
    program.getCurrentDirectory?.() ?? process.cwd()
  ).replaceAll("\\", "/");
  let cur = startDir;
  let candidate = startDir;
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      existsSync(join(cur, "pnpm-workspace.yaml")) ||
      existsSync(join(cur, ".git")) ||
      existsSync(join(cur, "packages"))
    ) {
      return cur;
    }
    if (existsSync(join(cur, "package.json"))) {
      candidate = cur;
    }
    const parent = dirname(cur).replaceAll("\\", "/");
    if (parent === cur) break;
    cur = parent;
  }
  return candidate;
}
