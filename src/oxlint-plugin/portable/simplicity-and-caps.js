import { relative, resolve } from "node:path";
import { packageOwner } from "./package-owner.js";
import {
  collectTypePropertyNames,
  recordProgramTypeDeclarations,
} from "./parameter-bag-checks.js";
import {
  hasPlatformSibling,
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  findVariable,
  functionReturnsJsx,
  hasWidgetDirective,
  staticPropertyName,
} from "../shared/scope.js";
import {
  firstPartyContract,
  getResolvedType,
  getTypeServices,
  resolvedDeclarationFiles,
  resolvedOwnedPropertyNames,
} from "../shared/type-services.js";

function nonBlankLineCount(text) {
  let count = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

function collectManifestTargetStems(entry, stems = new Set()) {
  if (typeof entry === "string") {
    const normalized = entry
      .replace(/^\.\//u, "")
      .replace(/^dist\//u, "src/")
      .replace(/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/u, "");
    stems.add(normalized);
    return stems;
  }
  if (entry && typeof entry === "object") {
    for (const child of Object.values(entry)) {
      collectManifestTargetStems(child, stems);
    }
  }
  return stems;
}

function isDeclaredPackageIndex(filename) {
  if (!/\/index\.[cm]?[jt]sx?$/u.test(filename)) return false;
  if (!filename.startsWith("/")) {
    return /(?:^|\/)src\/index\.[cm]?[jt]sx?$|^index\.[cm]?[jt]sx?$/u.test(
      filename
    );
  }
  const owner = packageOwner(filename);
  if (!owner) {
    return /(?:^|\/)src\/index\.[cm]?[jt]sx?$/u.test(filename);
  }
  const relFile = relative(owner.directory, resolve(filename))
    .replaceAll("\\", "/")
    .replace(/\.[cm]?[jt]sx?$/u, "");
  if (relFile === "index" || relFile === "src/index") return true;
  const stems = collectManifestTargetStems({
    main: owner.manifest.main,
    module: owner.manifest.module,
    types: owner.manifest.types,
    bin: owner.manifest.bin,
    exports: owner.manifest.exports,
  });
  return stems.has(relFile);
}

function isOwnSliceReexport(stem, stmt) {
  if (!stem || typeof stmt.source?.value !== "string") return false;
  const src = stmt.source.value;
  return src.startsWith(`./${stem}.`) || src.startsWith(`./${stem}-`);
}

function collectFunctionParamTypeLines(stmt, sourceCode) {
  const decl =
    stmt.type === "ExportNamedDeclaration" ||
    stmt.type === "ExportDefaultDeclaration"
      ? stmt.declaration
      : stmt;
  if (decl?.type !== "FunctionDeclaration") return 0;
  return (decl.params ?? []).reduce(
    (sum, parameter) =>
      sum +
      (parameter.typeAnnotation
        ? nonBlankLineCount(sourceCode.getText(parameter.typeAnnotation))
        : 0),
    0
  );
}

function checkSplitModuleCeremony(programNode, context) {
  const sourceCode = context.sourceCode;
  const totalLines = nonBlankLineCount(sourceCode.text);
  if (totalLines <= 120) return;
  let ceremonyLines = 0;
  let typeDeclCount = 0;
  let runtimeFunctionCount = 0;
  for (const stmt of programNode.body) {
    const inner =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (
      stmt.type === "ImportDeclaration" ||
      (stmt.type === "ExportNamedDeclaration" && stmt.exportKind === "type")
    ) {
      ceremonyLines += nonBlankLineCount(sourceCode.getText(stmt));
      continue;
    }
    if (
      inner?.type === "TSInterfaceDeclaration" ||
      inner?.type === "TSTypeAliasDeclaration"
    ) {
      typeDeclCount += 1;
      ceremonyLines += nonBlankLineCount(sourceCode.getText(stmt));
      continue;
    }
    if (inner?.type === "FunctionDeclaration") {
      runtimeFunctionCount += 1;
      ceremonyLines += collectFunctionParamTypeLines(stmt, sourceCode);
    }
  }
  if (
    runtimeFunctionCount >= 1 &&
    typeDeclCount >= 1 &&
    ceremonyLines / totalLines > 0.35
  ) {
    context.report({
      node: programNode,
      message:
        "Module spends over 35% of its non-blank lines on import, type, and parameter ceremony; keep coupled helpers in their owning module.",
    });
  }
}

function checkReexports(node, stem, context) {
  if (node.body.length === 0) return;
  const allReexports = node.body.every(
    (stmt) =>
      stmt.type === "ExportAllDeclaration" ||
      (stmt.type === "ExportNamedDeclaration" &&
        stmt.source !== null &&
        stmt.declaration === null)
  );
  if (allReexports) {
    if (node.body.every((stmt) => isOwnSliceReexport(stem, stmt))) {
      return;
    }
    context.report({
      node,
      message:
        "Module only re-exports symbols from other modules; import from the owning module directly.",
    });
    return;
  }
  for (const stmt of node.body) {
    if (
      stmt.type === "ExportNamedDeclaration" &&
      stmt.declaration === null &&
      stmt.exportKind !== "type" &&
      typeof stmt.source?.value === "string" &&
      stmt.source.value.startsWith("./") &&
      !isOwnSliceReexport(stem, stmt) &&
      stmt.specifiers.some((spec) => spec.exportKind !== "type")
    ) {
      context.report({
        node: stmt,
        message:
          "Do not re-export runtime symbols from a relative sibling in a non-index module; import from the owning module directly.",
      });
    }
  }
  checkSplitModuleCeremony(node, context);
}

function inspectPropFieldUtilization(propIdent, sourceCode, context) {
  const services = getTypeServices(sourceCode);
  if (!services) return;
  const contract = firstPartyContract(
    getResolvedType(propIdent, sourceCode),
    services
  );
  if (!contract || contract.properties.length < 8) return;
  const binding = findVariable(sourceCode, propIdent);
  if (!binding) return;
  const readFields = new Set();
  let sawRead = false;
  for (const ref of binding.references) {
    if (!ref.isRead()) continue;
    sawRead = true;
    const parent = ref.identifier.parent;
    if (
      parent?.type === "MemberExpression" &&
      parent.object === ref.identifier
    ) {
      const key = staticPropertyName(parent);
      if (!key) return;
      readFields.add(key);
      continue;
    }
    if (
      parent?.type === "VariableDeclarator" &&
      parent.init === ref.identifier &&
      parent.id?.type === "ObjectPattern"
    ) {
      for (const prop of parent.id.properties) {
        if (prop.type === "RestElement" || prop.computed || !prop.key?.name) {
          return;
        }
        readFields.add(prop.key.name);
      }
      continue;
    }
    return;
  }
  if (!sawRead || readFields.size === 0 || readFields.size > 3) return;
  if (readFields.size / contract.properties.length > 0.3) return;
  const fieldsText = [...readFields].slice(0, 3).join(", ");
  context.report({
    node: propIdent,
    message: `Component prop '${propIdent.name}' accepts ${contract.properties.length}-field '${contract.name}' but only reads ${readFields.size} field(s) (${fieldsText}); pass narrow scalar/view props instead of coupling this render node to an overloaded domain record.`,
  });
}

function checkOverloadedLeafProps(firstParam, context) {
  if (firstParam?.type !== "ObjectPattern") return;
  for (const property of firstParam.properties) {
    if (property.type !== "Property") continue;
    const target =
      property.value?.type === "AssignmentPattern"
        ? property.value.left
        : property.value;
    if (target?.type === "Identifier") {
      inspectPropFieldUtilization(target, context.sourceCode, context);
    }
  }
}

function checkComponentProps(node, typeDeclarations, context) {
  if (
    !functionReturnsJsx(node) ||
    hasWidgetDirective(node) ||
    node.params.length === 0 ||
    node.params.length > 2
  ) {
    return;
  }
  const max = context.options[0]?.max ?? 7;
  const first = node.params[0];
  let propCount = 0;
  if (first.type === "ObjectPattern") {
    propCount = first.properties.filter(
      (property) => property.type === "Property"
    ).length;
  }
  const annotation = first.typeAnnotation?.typeAnnotation;
  let annotationCount = collectTypePropertyNames(
    annotation,
    typeDeclarations
  ).size;
  if (annotation) {
    const files = resolvedDeclarationFiles(annotation, context.sourceCode);
    if (
      files.length > 0 &&
      files.every((file) => !file.includes("node_modules"))
    ) {
      annotationCount = Math.max(
        annotationCount,
        resolvedOwnedPropertyNames(annotation, context.sourceCode)?.length ?? 0
      );
    }
  }
  const total = Math.max(propCount, annotationCount);
  if (total > max) {
    context.report({
      node: first,
      message: `Component accepts ${total} props (max ${max}); group cohesive props or compose children instead.`,
    });
    return;
  }
  checkOverloadedLeafProps(first, context);
}

function createComponentPropChecks(context) {
  const typeDeclarations = new Map();
  const check = (node) => checkComponentProps(node, typeDeclarations, context);
  return {
    Program(node) {
      recordProgramTypeDeclarations(node, typeDeclarations);
    },
    FunctionDeclaration: check,
    FunctionExpression: check,
    ArrowFunctionExpression: check,
  };
}

export const reactMaxComponentPropsRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow React components with more than 7 props.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          max: { type: "number" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    return createComponentPropChecks(context);
  },
};

const AST_META_KEYS = new Set([
  "parent",
  "loc",
  "range",
  "start",
  "end",
  "extra",
]);
const SIDE_EFFECT_NODE_TYPES = new Set([
  "AssignmentExpression",
  "AwaitExpression",
  "CallExpression",
  "NewExpression",
  "TaggedTemplateExpression",
  "UpdateExpression",
  "YieldExpression",
]);
const NESTED_FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

function singleExitStatement(stmt) {
  if (!stmt) return null;
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") {
    return stmt;
  }
  if (stmt.type === "BlockStatement" && stmt.body.length === 1) {
    return singleExitStatement(stmt.body[0]);
  }
  return null;
}

function sameAstNode(left, right) {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, idx) => sameAstNode(entry, right[idx]))
    );
  }
  if (left.type !== right.type) return false;
  const isAstRecord = typeof left.type === "string";
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (AST_META_KEYS.has(key) || (isAstRecord && key === "raw")) continue;
    if (!sameAstNode(left[key], right[key])) return false;
  }
  return true;
}

function containsMatchingNode(rootNode, sourceCode, predicate) {
  const pending = [rootNode];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current.type !== "string") continue;
    if (predicate(current)) return true;
    if (current !== rootNode && NESTED_FUNCTION_TYPES.has(current.type)) {
      continue;
    }
    for (const key of sourceCode.visitorKeys[current.type] ?? []) {
      for (const child of [current[key]].flat()) {
        if (child?.type) pending.push(child);
      }
    }
  }
  return false;
}

function collectTypeGuardIdentifiers(testNode, out = new Set()) {
  if (!testNode || typeof testNode.type !== "string") return out;
  if (testNode.type === "ParenthesizedExpression") {
    return collectTypeGuardIdentifiers(testNode.expression, out);
  }
  if (testNode.type === "UnaryExpression" && testNode.operator === "!") {
    return collectTypeGuardIdentifiers(testNode.argument, out);
  }
  if (testNode.type === "LogicalExpression") {
    collectTypeGuardIdentifiers(testNode.left, out);
    return collectTypeGuardIdentifiers(testNode.right, out);
  }
  if (testNode.type !== "BinaryExpression") return out;
  if (
    testNode.operator === "instanceof" &&
    testNode.left?.type === "Identifier"
  ) {
    out.add(testNode.left.name);
  } else if (
    testNode.operator === "in" &&
    testNode.right?.type === "Identifier"
  ) {
    out.add(testNode.right.name);
  } else {
    for (const side of [testNode.left, testNode.right]) {
      if (
        side?.type === "UnaryExpression" &&
        side.operator === "typeof" &&
        side.argument?.type === "Identifier"
      ) {
        out.add(side.argument.name);
      }
    }
  }
  return out;
}

function usesNarrowedDispatch(exitArg, narrowedNames, sourceCode) {
  if (!exitArg || narrowedNames.size === 0) return false;
  return containsMatchingNode(
    exitArg,
    sourceCode,
    (candidate) =>
      (candidate.type === "CallExpression" ||
        candidate.type === "NewExpression" ||
        candidate.type === "MemberExpression") &&
      containsMatchingNode(
        candidate,
        sourceCode,
        (inner) => inner.type === "Identifier" && narrowedNames.has(inner.name)
      )
  );
}

function checkIdenticalGuardFallthrough(statements, context) {
  if (!Array.isArray(statements) || statements.length < 2) return;
  const sourceCode = context.sourceCode;
  for (let idx = 0; idx < statements.length - 1; idx += 1) {
    const stmt = statements[idx];
    if (stmt.type !== "IfStatement" || stmt.alternate !== null) continue;
    const branchExit = singleExitStatement(stmt.consequent);
    const nextExit = singleExitStatement(statements[idx + 1]);
    if (!branchExit || !nextExit || branchExit.type !== nextExit.type) continue;
    if (!sameAstNode(branchExit.argument, nextExit.argument)) continue;
    if (
      containsMatchingNode(stmt.test, sourceCode, (candidate) =>
        SIDE_EFFECT_NODE_TYPES.has(candidate.type)
      )
    ) {
      continue;
    }
    const narrowedNames = collectTypeGuardIdentifiers(stmt.test);
    if (usesNarrowedDispatch(branchExit.argument, narrowedNames, sourceCode)) {
      continue;
    }
    context.report({
      node: stmt,
      message:
        "Redundant guard branch returns/throws the exact same value as the immediately following fallthrough statement; delete the no-op branch.",
    });
  }
}

export const noRedundantGuardRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow pure guard `if` branches without `else` that return or throw the exact same expression as the immediately following fallthrough statement.",
    },
    schema: [
      {
        type: "object",
        properties: scopeProperties,
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    return {
      BlockStatement(node) {
        checkIdenticalGuardFallthrough(node.body, context);
      },
      SwitchCase(node) {
        checkIdenticalGuardFallthrough(node.consequent, context);
      },
    };
  },
};

export const noReexportOnlyModuleRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow barrel or shim modules whose only statements are re-exports.",
    },
    schema: [
      {
        type: "object",
        properties: scopeProperties,
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const filename = ruleFilename(context);
    if (
      isDeclaredPackageIndex(filename) ||
      /(?:^|\/)[^/]+\.config\.[cm]?[jt]sx?$/u.test(filename) ||
      /\.(?:ios|android|native|web|electron)\.[cm]?[jt]sx?$/u.test(filename) ||
      /(?:^|\/)app\/.*\.[cm]?[jt]sx?$/u.test(filename)
    ) {
      return {};
    }
    const baseMatch = filename.match(/\/([^/]+)\.[cm]?[jt]sx?$/u);
    const stem = baseMatch ? baseMatch[1] : null;
    if (hasPlatformSibling(filename)) return {};
    return {
      Program(node) {
        checkReexports(node, stem, context);
      },
    };
  },
};
