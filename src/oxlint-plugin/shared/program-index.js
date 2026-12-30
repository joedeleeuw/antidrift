import { existsSync } from "node:fs";

import {
  getTypeServices,
  getTypeScript,
  programSourceFiles,
} from "./type-services.js";
import { isTestFile } from "./scope.js";
import {
  addSetEntry,
  recordImplementedSeams,
  resolveSymbolKey,
} from "./implemented-seams.js";
import {
  contentSignature,
  createEmptyFileSnapshot,
  extractArrayLiteralsFromInit,
  extractAstMemberTypeText,
  extractStringLiteralsFromUnion,
  isExported,
  normalizeTypeText,
  resolveWorkspaceRoot,
  scalarIdFieldKeys,
  syncUnloadedWorkspacePackages,
} from "./workspace-package-scan.js";

const workspaceIndexCache = new Map();
const programFastCache = new WeakMap();

const DEFAULT_LIB_OR_NODE_TYPES_RE =
  /\/(?:typescript|@typescript\/[^/]+)\/lib\/[^/]+\.d\.ts$|\/node_modules\/@types\/node\//u;
const NODE_MODULES_PRIVATE_PATH_RE = /\/(?:_?internal|_?private)\//u;
const BUILD_OUTPUT_RE = /(?:^|\/)(?:dist|build|coverage)\//u;
const GENERATED_PATH_RE =
  /(?:^|\/)(?:_generated|__generated__|generated)\/|\.(?:gen|generated)\.[cm]?tsx?$/u;
const GENERATED_HEADER_RE = /@generated\b|DO NOT EDIT|auto-?generated/iu;

const ORIGIN_PRIORITY = {
  generated: 0,
  node_modules: 1,
  package: 2,
  workspace: 3,
};

export function classifyFileOriginPriority(fileName) {
  const normalized = (fileName ?? "").replaceAll("\\", "/");
  if (GENERATED_PATH_RE.test(normalized)) return ORIGIN_PRIORITY.generated;
  if (normalized.includes("/node_modules/")) {
    return ORIGIN_PRIORITY.node_modules;
  }
  if (normalized.includes("/packages/")) return ORIGIN_PRIORITY.package;
  return ORIGIN_PRIORITY.workspace;
}

function classifySourceFileOrigin(program, sourceFile) {
  if (!sourceFile || program.isSourceFileDefaultLibrary?.(sourceFile)) {
    return null;
  }
  const fileName = (sourceFile.fileName ?? "").replaceAll("\\", "/");
  if (!fileName || DEFAULT_LIB_OR_NODE_TYPES_RE.test(fileName)) return null;
  if (fileName.includes("/node_modules/")) {
    const insideNodeModules = fileName.slice(
      fileName.lastIndexOf("/node_modules/") + "/node_modules/".length
    );
    if (NODE_MODULES_PRIVATE_PATH_RE.test(`/${insideNodeModules}`)) return null;
    return "node_modules";
  }
  if (BUILD_OUTPUT_RE.test(fileName)) return null;
  if (
    GENERATED_PATH_RE.test(fileName) ||
    GENERATED_HEADER_RE.test((sourceFile.text ?? "").slice(0, 512))
  ) {
    return "generated";
  }
  if (fileName.includes("/packages/")) return "package";
  return "workspace";
}

export function canonicalPropTypeText(propType, checker) {
  if (!propType || !checker) return null;
  if (propType.isUnion?.() && Array.isArray(propType.types)) {
    const parts = propType.types
      .map((part) => checker.typeToString?.(part, undefined, 1))
      .filter(Boolean);
    if (parts.length > 0) {
      return normalizeTypeText([...new Set(parts)].toSorted().join(" | "));
    }
  }
  return normalizeTypeText(
    checker.typeToString?.(propType, undefined, 1) ?? null
  );
}

function addOwnerToBucketMap(bucketMap, key, owner) {
  let bucket = bucketMap.get(key);
  if (!bucket) {
    bucket = [];
    bucketMap.set(key, bucket);
  }
  bucket.push(owner);
}

const SCHEMA_OUTPUT_PROPS = ["_output", "Type", "static", "type"];

export function unwrapOwnedCarrierType(targetType, checker) {
  if (!targetType || !checker) return targetType;
  for (const propName of SCHEMA_OUTPUT_PROPS) {
    const sym = checker.getPropertyOfType(targetType, propName);
    const propType = sym && checker.getTypeOfSymbol?.(sym);
    if (propType && (propType.flags & 3) === 0) {
      return propType;
    }
  }
  const typesSym = checker.getPropertyOfType(targetType, "_types");
  const typesRecord = typesSym && checker.getTypeOfSymbol?.(typesSym);
  const outSym =
    typesRecord && checker.getPropertyOfType(typesRecord, "output");
  const outType = outSym && checker.getTypeOfSymbol?.(outSym);
  if (outType && (outType.flags & 3) === 0) return outType;
  return targetType;
}

function sortedUniqueUnionLiterals(literals) {
  const unique = [...new Set(literals)].toSorted();
  return unique.length >= 2 && unique.length === literals.length
    ? unique
    : null;
}

function unionConstituents(targetType, checker) {
  if (targetType?.isUnion?.()) return targetType.types ?? [];
  if (checker?.isTupleType?.(targetType)) {
    return checker.getTypeArguments?.(targetType) ?? [];
  }
  return [];
}

function extractStringUnionLiterals(targetType, checker) {
  const constituents = unionConstituents(targetType, checker);
  if (constituents.length < 2 || constituents.length > 50) return null;
  const literals = [];
  for (const part of constituents) {
    if (part?.intrinsicName === "undefined" || part?.intrinsicName === "null") {
      continue;
    }
    if (!part?.isStringLiteral?.() || typeof part.value !== "string") {
      return null;
    }
    literals.push(part.value);
  }
  return sortedUniqueUnionLiterals(literals);
}

function isLocalSchemaBinding(sourceFile, targetName) {
  if (typeof targetName !== "string") return false;
  for (const stmt of sourceFile?.statements ?? []) {
    for (const varDecl of stmt.declarationList?.declarations ?? []) {
      if (varDecl.name?.text !== targetName) continue;
      const init = varDecl.initializer;
      return Boolean(
        init && !(typeof init.text === "string" && !init.expression)
      );
    }
  }
  return false;
}

function isDerivedAliasDeclaration(decl) {
  if (!decl) return false;
  if (
    typeof decl.initializer?.text === "string" &&
    !decl.initializer.expression
  ) {
    return true;
  }
  const typeNode = decl.type;
  if (!typeNode?.typeName) return false;
  const refName =
    typeof typeNode.typeName.text === "string"
      ? typeNode.typeName.text
      : typeNode.typeName.right?.text;
  if (refName !== "infer" && refName !== "Infer" && refName !== "Static") {
    return true;
  }
  const targetName = typeNode.typeArguments?.[0]?.exprName?.text;
  return !isLocalSchemaBinding(decl.getSourceFile?.(), targetName);
}

function resolveExportTargetType(expSymbol, fileName, checker) {
  if ((expSymbol.flags & 2_097_152) !== 0) return null;
  const decl = expSymbol.declarations?.[0];
  const declFile = decl?.getSourceFile?.()?.fileName?.replaceAll("\\", "/");
  if ((declFile && declFile !== fileName) || isDerivedAliasDeclaration(decl)) {
    return null;
  }
  const declaredType = checker.getDeclaredTypeOfSymbol(expSymbol);
  if ((declaredType?.flags ?? 0) > 1) {
    return unwrapOwnedCarrierType(declaredType, checker);
  }
  const rawType = checker.getTypeOfSymbol?.(expSymbol);
  if (!rawType) return null;
  const unwrapped = unwrapOwnedCarrierType(rawType, checker);
  if (unwrapped !== rawType || checker.isTupleType?.(rawType)) {
    return unwrapped;
  }
  return null;
}

function extractPropTypesFromChecker(targetType, fields, checker) {
  const propTypes = new Map();
  for (const propName of fields) {
    const sym = checker.getPropertyOfType(targetType, propName);
    const propType = sym && checker.getTypeOfSymbol?.(sym);
    const text = canonicalPropTypeText(propType, checker);
    if (!text) return null;
    propTypes.set(propName, text);
  }
  return propTypes;
}

function recordTableCatalogExport(
  expSymbol,
  fileName,
  origin,
  checker,
  snapshot
) {
  const rawType = checker.getTypeOfSymbol?.(expSymbol);
  if (!rawType) return;
  const memberSymbols = checker.getPropertiesOfType(rawType) ?? [];
  if (memberSymbols.length < 1 || memberSymbols.length > 80) return;
  const priority = ORIGIN_PRIORITY[origin] ?? 2;
  const inferSelectSym = checker.getPropertyOfType(rawType, "$inferSelect");
  if (inferSelectSym) {
    const rowType = checker.getTypeOfSymbol?.(inferSelectSym);
    const fields = (checker.getPropertiesOfType(rowType) ?? [])
      .map((prop) => prop?.name)
      .filter((col) => typeof col === "string" && !col.startsWith("__"));
    const unique = [...new Set(fields)].toSorted();
    if (unique.length >= 2 && unique.length <= 40) {
      snapshot.exportedOwners.push({
        name: expSymbol.name,
        fileName,
        origin,
        priority,
        kind: "table",
        fields: unique,
        fieldSet: new Set(unique),
        fieldKey: unique.join(","),
        propTypes: extractPropTypesFromChecker(rowType, unique, checker),
      });
    }
    return;
  }
  for (const prop of memberSymbols) {
    const tableName = prop?.name;
    if (typeof tableName !== "string" || tableName.startsWith("__")) continue;
    const entryType = checker.getTypeOfSymbol?.(prop);
    const colsSym =
      entryType && checker.getPropertyOfType(entryType, "columns");
    const colsType = colsSym && checker.getTypeOfSymbol?.(colsSym);
    if (!colsType) continue;
    const colNames = (checker.getPropertiesOfType(colsType) ?? [])
      .map((col) => col?.name)
      .filter((col) => typeof col === "string" && !col.startsWith("__"));
    const unique = [...new Set(colNames)].toSorted();
    if (unique.length < 2 || unique.length > 40) continue;
    snapshot.exportedOwners.push({
      name: tableName,
      fileName,
      origin,
      priority,
      kind: "table",
      fields: unique,
      fieldSet: new Set(unique),
      fieldKey: unique.join(","),
      propTypes: null,
    });
  }
}

function recordExportedSymbol(expSymbol, fileName, origin, checker, snapshot) {
  const name = expSymbol?.name;
  if (typeof name !== "string" || name.startsWith("__")) return;
  if (origin === "package" || origin === "workspace") {
    snapshot.declaredNames.add(name);
  }
  const priority = ORIGIN_PRIORITY[origin] ?? 2;
  for (const fieldKey of scalarIdFieldKeys(name)) {
    snapshot.scalarIdSchemas.set(fieldKey, { name, fileName, priority });
  }
  const targetType = resolveExportTargetType(expSymbol, fileName, checker);
  if (!targetType) {
    if (origin !== "node_modules") {
      recordTableCatalogExport(expSymbol, fileName, origin, checker, snapshot);
    }
    return;
  }
  const unionLiterals = extractStringUnionLiterals(targetType, checker);
  if (unionLiterals) {
    snapshot.unionOwners.push({
      name,
      fileName,
      origin,
      priority,
      literals: unionLiterals,
      unionKey: unionLiterals.join("|"),
    });
    return;
  }
  const propertyNames = (checker.getPropertiesOfType(targetType) ?? [])
    .map((prop) => prop?.name)
    .filter(
      (propName) => typeof propName === "string" && !propName.startsWith("__")
    );
  if (propertyNames.length < 2 || propertyNames.length > 40) return;
  const fields = [...new Set(propertyNames)].toSorted();
  const propTypes =
    fields.length >= 2
      ? extractPropTypesFromChecker(targetType, fields, checker)
      : null;
  if (!propTypes) return;
  snapshot.exportedOwners.push({
    name,
    fileName,
    origin,
    priority,
    fields,
    fieldSet: new Set(fields),
    fieldKey: fields.join(","),
    propTypes,
  });
}

function isEligibleAstShapeStatement(statement, members) {
  if (
    typeof statement?.name?.text !== "string" ||
    statement.typeParameters?.length > 0 ||
    statement.heritageClauses?.length > 0
  ) {
    return false;
  }
  return (
    Array.isArray(members) &&
    members.length >= 2 &&
    members.length <= 40 &&
    !(statement.type?.members && statement.type.parameters)
  );
}

function isPropertySignatureMember(member) {
  const propName = member?.name?.text;
  return (
    typeof propName === "string" &&
    !propName.startsWith("__") &&
    Boolean(member.type) &&
    !Array.isArray(member.parameters)
  );
}

function extractAstStatementShape(statement, sourceText) {
  const members = statement.members ?? statement.type?.members;
  if (!isEligibleAstShapeStatement(statement, members)) {
    return null;
  }
  const propTypes = new Map();
  for (const member of members) {
    if (!isPropertySignatureMember(member)) return null;
    const propName = member.name.text;
    if (propTypes.has(propName)) return null;
    const typeText = extractAstMemberTypeText(member, sourceText);
    if (!typeText) return null;
    propTypes.set(propName, typeText);
  }
  const fields = [...propTypes.keys()].toSorted();
  return fields.length >= 2 ? { fields, propTypes } : null;
}

function extractAstTypeUnionLiterals(types) {
  if (!Array.isArray(types) || types.length < 2 || types.length > 50) {
    return null;
  }
  const literals = [];
  for (const part of types) {
    const text = part?.literal?.text;
    if (typeof text !== "string") return null;
    literals.push(text);
  }
  return sortedUniqueUnionLiterals(literals);
}

function extractAstUnionLiterals(statement) {
  if (
    typeof statement?.name?.text !== "string" ||
    statement.typeParameters?.length > 0
  ) {
    return null;
  }
  if (Array.isArray(statement.type?.types)) {
    return extractAstTypeUnionLiterals(statement.type.types);
  }
  if (
    Array.isArray(statement.members) &&
    !statement.type &&
    statement.members.length >= 2 &&
    statement.members.length <= 50 &&
    statement.members.every((member) => !member.type && member.name?.text)
  ) {
    const literals = statement.members.map(
      (member) => member.initializer?.text ?? member.name.text
    );
    return sortedUniqueUnionLiterals(literals);
  }
  return null;
}

function collectModuleDeclarationStatements(
  statements,
  ts,
  out,
  depth = 0,
  requireExport = false
) {
  if (!Array.isArray(statements) || depth > 2) return;
  for (const statement of statements) {
    if (
      ts &&
      ts.isModuleDeclaration(statement) &&
      ts.isStringLiteral(statement.name) &&
      statement.body &&
      ts.isModuleBlock(statement.body)
    ) {
      collectModuleDeclarationStatements(
        statement.body.statements,
        ts,
        out,
        depth + 1,
        true
      );
      continue;
    }
    if ((!requireExport && depth === 0) || (ts && isExported(ts, statement))) {
      out.push(statement);
    }
  }
}

function indexAstStatementOwners(sourceFile, origin, snapshot) {
  const fileName = sourceFile.fileName.replaceAll("\\", "/");
  const sourceText = sourceFile.text ?? "";
  const ts = getTypeScript(fileName);
  const requireExport = Boolean(
    origin === "node_modules" && ts?.isExternalModule?.(sourceFile)
  );
  const statements = [];
  collectModuleDeclarationStatements(
    sourceFile.statements ?? [],
    ts,
    statements,
    0,
    requireExport
  );
  for (const statement of statements) {
    const unionLiterals = extractAstUnionLiterals(statement);
    if (unionLiterals) {
      snapshot.unionOwners.push({
        name: statement.name.text,
        fileName,
        origin,
        priority: ORIGIN_PRIORITY[origin] ?? 2,
        literals: unionLiterals,
        unionKey: unionLiterals.join("|"),
      });
      continue;
    }
    const shape = extractAstStatementShape(statement, sourceText);
    if (!shape) continue;
    snapshot.exportedOwners.push({
      name: statement.name.text,
      fileName,
      origin,
      priority: ORIGIN_PRIORITY[origin] ?? 2,
      fields: shape.fields,
      fieldSet: new Set(shape.fields),
      fieldKey: shape.fields.join(","),
      propTypes: shape.propTypes,
    });
  }
}

function bumpCallStats(callStats, key, argCount, inTestFile) {
  if (!key) return;
  let stats = callStats.get(key);
  if (!stats) {
    stats = {
      totalCalls: 0,
      nonTestCalls: 0,
      maxArgsNonTest: 0,
      maxArgsTest: 0,
    };
    callStats.set(key, stats);
  }
  stats.totalCalls += 1;
  if (inTestFile) {
    if (argCount > stats.maxArgsTest) stats.maxArgsTest = argCount;
  } else {
    stats.nonTestCalls += 1;
    if (argCount > stats.maxArgsNonTest) stats.maxArgsNonTest = argCount;
  }
}

function recordCallNode(tsNode, inTestFile, snapshot) {
  if (
    !tsNode.expression ||
    !Array.isArray(tsNode.arguments) ||
    tsNode.typeName
  ) {
    return null;
  }
  const directCalleeName =
    typeof tsNode.expression.text === "string" ? tsNode.expression.text : null;
  const memberCalleeName =
    typeof tsNode.expression.name?.text === "string"
      ? tsNode.expression.name.text
      : null;
  if (!directCalleeName && !memberCalleeName) return null;
  const argCount = tsNode.arguments.length;
  if (directCalleeName) {
    bumpCallStats(snapshot.callStats, directCalleeName, argCount, inTestFile);
  }
  return argCount;
}

function isEffectPropertyAccess(node, ts) {
  if (
    ts
      ? !ts.isPropertyAccessExpression(node)
      : !node || !node.expression || !node.name
  ) {
    return false;
  }
  const target = node.expression.text;
  const property = node.name.text;
  if (target === "Context" && property === "Tag") return true;
  if (target === "Effect" && (property === "Service" || property === "Tag")) {
    return true;
  }
  if (
    target === "Layer" &&
    (property === "succeed" ||
      property === "effect" ||
      property === "scoped" ||
      property === "provide")
  ) {
    return true;
  }
  return false;
}

function recordImportSignals(sourceFile, snapshot) {
  for (const statement of sourceFile.statements ?? []) {
    const moduleSpec = statement.moduleSpecifier?.text;
    if (typeof moduleSpec !== "string") continue;
    if (moduleSpec === "effect" || moduleSpec.startsWith("@effect/")) {
      snapshot.isEffectModule = true;
    }
    const clause =
      statement.importClause?.namedBindings ?? statement.exportClause;
    for (const specifier of clause?.elements ?? []) {
      const importedName = specifier.propertyName?.text ?? specifier.name?.text;
      if (typeof importedName === "string") {
        snapshot.importCounts.set(
          importedName,
          (snapshot.importCounts.get(importedName) ?? 0) + 1
        );
      }
    }
  }
}

function recordEffectSignal(snapshot, tsNode, ts) {
  if (!snapshot.isEffectModule && isEffectPropertyAccess(tsNode, ts)) {
    snapshot.isEffectModule = true;
  }
}

function pushUnexportedUnion(snapshot, name, literals) {
  if (!literals || literals.length < 3) return;
  snapshot.unexportedUnions.push({
    name,
    fileName: snapshot.fileName,
    unionKey: literals.join("|"),
  });
}

function recordInlineEnumUnionCall(tsNode, snapshot, ts) {
  const callee = tsNode.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    (callee.name.text !== "enum" && callee.name.text !== "picklist")
  ) {
    return;
  }
  const arg = tsNode.arguments[0];
  if (!ts.isArrayLiteralExpression(arg) || arg.elements.length < 3) return;
  const literals = [];
  for (const element of arg.elements) {
    if (!ts.isStringLiteral(element)) return;
    literals.push(element.text);
  }
  pushUnexportedUnion(
    snapshot,
    tsNode.parent?.name?.text ?? "inline",
    sortedUniqueUnionLiterals(literals)
  );
}

function recordUnexportedUnionNode(tsNode, snapshot, ts) {
  if (!ts || !tsNode) return;
  if (ts.isTypeAliasDeclaration(tsNode) && !isExported(ts, tsNode)) {
    pushUnexportedUnion(
      snapshot,
      tsNode.name.text,
      extractStringLiteralsFromUnion(ts, tsNode.type)
    );
    return;
  }
  if (
    ts.isVariableDeclaration(tsNode) &&
    ts.isIdentifier(tsNode.name) &&
    tsNode.initializer &&
    tsNode.parent?.parent &&
    ts.isVariableStatement(tsNode.parent.parent) &&
    !isExported(ts, tsNode.parent.parent)
  ) {
    pushUnexportedUnion(
      snapshot,
      tsNode.name.text,
      extractArrayLiteralsFromInit(ts, tsNode.initializer)
    );
    return;
  }
  if (
    ts.isCallExpression(tsNode) &&
    tsNode.arguments?.length > 0 &&
    !ts.isVariableDeclaration(tsNode.parent)
  ) {
    recordInlineEnumUnionCall(tsNode, snapshot, ts);
  }
}

function walkSourceFileNode(tsNode, walkContext) {
  if (!tsNode || typeof tsNode !== "object") return;
  const { inTestFile, checker, snapshot, ts } = walkContext;
  recordEffectSignal(snapshot, tsNode, ts);
  if (!inTestFile) {
    recordUnexportedUnionNode(tsNode, snapshot, ts);
    recordImplementedSeams(tsNode, checker, snapshot, ts);
  }
  if (typeof tsNode.name?.text === "string" && tsNode.parent?.statements) {
    snapshot.declaredNames.add(tsNode.name.text);
  }
  const argCount = recordCallNode(tsNode, inTestFile, snapshot);
  if (argCount !== null) {
    bumpCallStats(
      snapshot.callStats,
      resolveSymbolKey(checker, tsNode.expression),
      argCount,
      inTestFile
    );
  }
  if (typeof tsNode.forEachChild === "function") {
    tsNode.forEachChild((child) => walkSourceFileNode(child, walkContext));
  }
}

function buildSourceFileSnapshot(sourceFile, origin, checker, signature) {
  const fileName = sourceFile.fileName.replaceAll("\\", "/");
  const snapshot = createEmptyFileSnapshot(fileName, origin, false);
  snapshot.signature = signature;
  if (origin === "node_modules") {
    indexAstStatementOwners(sourceFile, origin, snapshot);
    return snapshot;
  }
  const inTest = isTestFile(fileName);
  if (!inTest) {
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    const moduleExports = moduleSymbol
      ? (checker.getExportsOfModule(moduleSymbol) ?? [])
      : [];
    if (moduleExports.length > 0) {
      for (const expSymbol of moduleExports) {
        recordExportedSymbol(expSymbol, fileName, origin, checker, snapshot);
      }
    } else {
      indexAstStatementOwners(sourceFile, origin, snapshot);
    }
  }
  if (!sourceFile.isDeclarationFile && origin !== "generated") {
    recordImportSignals(sourceFile, snapshot);
    walkSourceFileNode(sourceFile, {
      inTestFile: inTest,
      checker,
      snapshot,
      ts: getTypeScript(fileName),
    });
  }
  return snapshot;
}

function sortOwnerBuckets(bucketMap) {
  for (const bucket of bucketMap.values()) {
    bucket.sort(
      (left, right) =>
        left.priority - right.priority ||
        left.fileName.localeCompare(right.fileName)
    );
  }
}

function mergeCallStats(targetMap, sourceMap) {
  for (const [key, stats] of sourceMap) {
    let acc = targetMap.get(key);
    if (!acc) {
      acc = {
        totalCalls: 0,
        nonTestCalls: 0,
        maxArgsNonTest: 0,
        maxArgsTest: 0,
      };
      targetMap.set(key, acc);
    }
    acc.totalCalls += stats.totalCalls;
    acc.nonTestCalls += stats.nonTestCalls;
    if (stats.maxArgsNonTest > acc.maxArgsNonTest) {
      acc.maxArgsNonTest = stats.maxArgsNonTest;
    }
    if (stats.maxArgsTest > acc.maxArgsTest) {
      acc.maxArgsTest = stats.maxArgsTest;
    }
  }
}

function mergeSnapshotIntoIndex(snapshot, index) {
  for (const owner of snapshot.exportedOwners) {
    index.exportedOwners.push(owner);
    addOwnerToBucketMap(index.ownersByFieldKey, owner.fieldKey, owner);
    for (const field of owner.fields) {
      addOwnerToBucketMap(index.ownersByFieldName, field, owner);
    }
  }
  for (const unionOwner of snapshot.unionOwners) {
    addOwnerToBucketMap(
      index.ownersByUnionKey,
      unionOwner.unionKey,
      unionOwner
    );
  }
  for (const entry of snapshot.unexportedUnions ?? []) {
    addOwnerToBucketMap(index.unexportedUnionsByKey, entry.unionKey, entry);
  }
  for (const [fieldKey, entry] of snapshot.scalarIdSchemas ?? []) {
    const prev = index.scalarIdSchemas.get(fieldKey);
    if (!prev || entry.priority < prev.priority) {
      index.scalarIdSchemas.set(fieldKey, entry);
    }
  }
  for (const name of snapshot.declaredNames) {
    addSetEntry(index.declaredNames, name, snapshot.fileName);
  }
  for (const [seamKey, impls] of snapshot.implementedSeams) {
    for (const implId of impls) {
      addSetEntry(index.implementedSeams, seamKey, implId);
    }
  }
  mergeCallStats(index.callStats, snapshot.callStats);
  for (const [importedName, count] of snapshot.importCounts) {
    index.importCounts.set(
      importedName,
      (index.importCounts.get(importedName) ?? 0) + count
    );
  }
  if (snapshot.isEffectModule) {
    index.effectModules.add(snapshot.fileName);
  }
}

function mergeFileSnapshots(fileSnapshots) {
  const index = {
    exportedOwners: [],
    ownersByFieldKey: new Map(),
    ownersByFieldName: new Map(),
    ownersByUnionKey: new Map(),
    unexportedUnionsByKey: new Map(),
    scalarIdSchemas: new Map(),
    declaredNames: new Map(),
    implementedSeams: new Map(),
    callStats: new Map(),
    importCounts: new Map(),
    effectModules: new Set(),
  };
  for (const snapshot of fileSnapshots.values()) {
    mergeSnapshotIntoIndex(snapshot, index);
  }
  sortOwnerBuckets(index.ownersByFieldKey);
  sortOwnerBuckets(index.ownersByFieldName);
  sortOwnerBuckets(index.ownersByUnionKey);
  return index;
}

function getWorkspaceState(program) {
  const root = resolveWorkspaceRoot(program);
  let state = workspaceIndexCache.get(root);
  if (!state) {
    state = {
      root,
      version: 0,
      fileSnapshots: new Map(),
      packageFiles: null,
      mergedIndex: null,
    };
    workspaceIndexCache.set(root, state);
  }
  return state;
}

function syncProgramIntoWorkspace(program, checker, workspaceState) {
  let changed = syncUnloadedWorkspacePackages(
    workspaceState,
    ORIGIN_PRIORITY.package
  );
  const sourceFiles = programSourceFiles(program);
  const activeSourceFiles = new Set();
  for (const sourceFile of sourceFiles) {
    const origin = classifySourceFileOrigin(program, sourceFile);
    if (!origin) continue;
    const fileName = sourceFile.fileName.replaceAll("\\", "/");
    activeSourceFiles.add(fileName);
    const signature = contentSignature(sourceFile.text ?? "");
    const existing = workspaceState.fileSnapshots.get(fileName);
    if (existing && existing.signature === signature && !existing.astOnly) {
      continue;
    }
    const snapshot = buildSourceFileSnapshot(
      sourceFile,
      origin,
      checker,
      signature
    );
    workspaceState.fileSnapshots.set(fileName, snapshot);
    changed = true;
  }
  for (const [fileName, snapshot] of workspaceState.fileSnapshots) {
    if (
      !snapshot.astOnly &&
      !activeSourceFiles.has(fileName) &&
      !existsSync(fileName)
    ) {
      workspaceState.fileSnapshots.delete(fileName);
      changed = true;
    }
  }
  if (changed || !workspaceState.mergedIndex) {
    workspaceState.version += 1;
    workspaceState.mergedIndex = mergeFileSnapshots(
      workspaceState.fileSnapshots
    );
  }
  return workspaceState.mergedIndex;
}

export function getProgramIndex(sourceCode) {
  const services = getTypeServices(sourceCode);
  if (!services?.program) return null;
  const fast = programFastCache.get(services.program);
  const workspaceState =
    fast?.workspaceState ?? getWorkspaceState(services.program);
  if (fast && fast.version === workspaceState.version) {
    return fast.index;
  }
  const index = syncProgramIntoWorkspace(
    services.program,
    services.checker,
    workspaceState
  );
  programFastCache.set(services.program, {
    workspaceState,
    version: workspaceState.version,
    index,
  });
  return index;
}
