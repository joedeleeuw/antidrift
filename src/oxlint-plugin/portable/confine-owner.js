import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import { staticPropertyKey, staticPropertyName } from "../shared/scope.js";
import {
  filenameForContext,
  isAstNode,
  isIdentifier,
  isMemberAccess,
  isStringLiteral,
} from "./ast.js";

const GLOBAL_ROOTS = ["window", "globalThis", "self"];
const HEADER_SET_METHODS = new Set(["set", "append", "setHeader"]);

const stringsFrom = (candidates) =>
  Array.isArray(candidates)
    ? candidates.filter((candidate) => typeof candidate === "string")
    : [];

const allowedPathsFrom = (entry, enforcement) => {
  const owner = stringsFrom(entry.owner);
  const allowed = enforcement.allowed;
  const allowedPaths = Array.isArray(allowed)
    ? allowed
        .map((candidate) =>
          typeof candidate === "string" ? candidate : candidate?.path
        )
        .filter((candidate) => typeof candidate === "string")
    : [];
  return [...owner, ...allowedPaths];
};

function parseConfiguredEntry(entry, buckets) {
  if (typeof entry !== "object" || entry === null) return;
  const { id, enforcement } = entry;
  if (
    typeof id !== "string" ||
    typeof enforcement !== "object" ||
    !enforcement
  ) {
    return;
  }
  const owner = stringsFrom(entry.owner).join(", ");
  const paths = allowedPathsFrom(entry, enforcement);
  if (enforcement.kind === "import") {
    buckets.importEntries.push({
      id,
      owner,
      paths,
      specifiers: stringsFrom(enforcement.specifiers),
      importNames: stringsFrom(enforcement.importNames),
      includeTypes: enforcement.includeTypes === true,
    });
    return;
  }
  if (enforcement.kind === "global-member") {
    const memberPath = stringsFrom(enforcement.path);
    if (typeof enforcement.object === "string" && memberPath.length > 0) {
      buckets.globalMemberEntries.push({
        id,
        owner,
        paths,
        object: enforcement.object,
        memberPath,
      });
    }
    return;
  }
  if (enforcement.kind === "http-header") {
    const names = stringsFrom(enforcement.names).map((name) =>
      name.toLowerCase()
    );
    if (names.length > 0) {
      buckets.headerEntries.push({ id, owner, paths, names });
    }
  }
}

const configuredEntries = (context) => {
  const buckets = {
    importEntries: [],
    globalMemberEntries: [],
    headerEntries: [],
  };
  const entries = context.options?.[0]?.entries;
  if (!Array.isArray(entries)) return buckets;
  for (const entry of entries) parseConfiguredEntry(entry, buckets);
  return buckets;
};

const coversFile = (allowedPath, filename) =>
  allowedPath.endsWith("/")
    ? filename.includes(allowedPath)
    : filename.endsWith(allowedPath);

const specifierSuffix = (specifier) =>
  `/${specifier.split("/").slice(-2).join("/")}`;

const isOwnedSpecifier = (specifiers, source) => {
  if (typeof source !== "string") return false;
  return specifiers.some((specifier) => {
    if (specifier.endsWith("/*")) {
      const prefix = specifier.slice(0, -1);
      return source.startsWith(prefix);
    }
    const suffix = specifierSuffix(specifier);
    return (
      source === specifier ||
      source.endsWith(suffix) ||
      source.endsWith(`${suffix}.ts`)
    );
  });
};

function matchesImportEntry(node, entry) {
  if (!isOwnedSpecifier(entry.specifiers, node.source?.value)) return false;
  if (node.type === "ImportExpression") return true;
  if (!entry.includeTypes && node.importKind === "type") return false;
  if (entry.importNames.length === 0) return true;
  const specifiers = node.specifiers ?? [];
  if (specifiers.length === 0) return false;
  return specifiers.some((spec) => {
    if (!entry.includeTypes && spec.importKind === "type") return false;
    if (spec.type === "ImportNamespaceSpecifier") return true;
    let importedName = "";
    if (spec.type === "ImportDefaultSpecifier") {
      importedName = "default";
    } else if (spec.imported?.type === "Identifier") {
      importedName = spec.imported.name;
    } else if (typeof spec.imported?.value === "string") {
      importedName = spec.imported.value;
    }
    return entry.importNames.includes(importedName);
  });
}

const isGlobalRoot = (node, object) =>
  isIdentifier(node, object) ||
  GLOBAL_ROOTS.some((root) => isMemberAccess(node, root, object));

const isMemberStep = (node, segment) =>
  isAstNode(node) &&
  node.type === "MemberExpression" &&
  node.computed === false &&
  isIdentifier(node.property, segment);

const isOwnedMemberPath = (node, object, memberPath) => {
  let current = node;
  for (const segment of memberPath.toReversed()) {
    if (!isMemberStep(current, segment)) return false;
    current = current.object;
  }
  return isGlobalRoot(current, object);
};

function matchesHeaderName(headerName, patterns) {
  if (typeof headerName !== "string") return false;
  const normalized = headerName.toLowerCase();
  return patterns.some((pattern) =>
    pattern.endsWith("*")
      ? normalized.startsWith(pattern.slice(0, -1))
      : normalized === pattern
  );
}

const reportUnownedUse = (context, node, entry) => {
  context.report({
    node,
    messageId: "unownedUse",
    data: {
      id: entry.id,
      owner: entry.owner,
      registry:
        context.options[0]?.registry ?? "this rule’s entries configuration",
    },
  });
};

function checkHeaderCall(node, activeHeaders, context) {
  const method = staticPropertyName(node.callee);
  if (HEADER_SET_METHODS.has(method) && isStringLiteral(node.arguments?.[0])) {
    for (const entry of activeHeaders) {
      if (matchesHeaderName(node.arguments[0].value, entry.names)) {
        reportUnownedUse(context, node, entry);
      }
    }
  }
}

const allowedSchema = {
  type: "array",
  items: {
    anyOf: [
      { type: "string", minLength: 1 },
      {
        type: "object",
        required: ["path"],
        additionalProperties: false,
        properties: { path: { type: "string", minLength: 1 } },
      },
    ],
  },
};

export default {
  meta: {
    type: "problem",
    messages: {
      unownedUse:
        "`{{id}}` is owned by {{owner}}. Go through the owner, or add this file to that entry's `allowed` list in {{registry}}.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          registry: { type: "string", minLength: 1 },
          entries: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "owner", "enforcement"],
              additionalProperties: false,
              properties: {
                id: { type: "string", minLength: 1 },
                owner: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string", minLength: 1 },
                },
                enforcement: {
                  type: "object",
                  required: ["kind"],
                  oneOf: [
                    {
                      properties: { kind: { enum: ["import"] } },
                      required: ["specifiers"],
                    },
                    {
                      properties: { kind: { enum: ["global-member"] } },
                      required: ["object", "path"],
                    },
                    {
                      properties: { kind: { enum: ["http-header"] } },
                      required: ["names"],
                    },
                  ],
                  additionalProperties: false,
                  properties: {
                    kind: { enum: ["import", "global-member", "http-header"] },
                    specifiers: { type: "array", items: { type: "string" } },
                    importNames: { type: "array", items: { type: "string" } },
                    includeTypes: { type: "boolean" },
                    object: { type: "string" },
                    path: { type: "array", items: { type: "string" } },
                    names: { type: "array", items: { type: "string" } },
                    allowed: allowedSchema,
                  },
                },
              },
            },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (!isRuleFile(context)) return {};
    const filename = filenameForContext(context);
    const { importEntries, globalMemberEntries, headerEntries } =
      configuredEntries(context);
    const applies = (entry) =>
      !entry.paths.some((allowedPath) => coversFile(allowedPath, filename));
    const activeImports = importEntries.filter(applies);
    const activeGlobalMembers = globalMemberEntries.filter(applies);
    const activeHeaders = headerEntries.filter(applies);
    if (
      activeImports.length === 0 &&
      activeGlobalMembers.length === 0 &&
      activeHeaders.length === 0
    ) {
      return {};
    }
    const inspectImport = (node) => {
      for (const entry of activeImports) {
        if (matchesImportEntry(node, entry)) {
          reportUnownedUse(context, node, entry);
        }
      }
    };
    return {
      ImportDeclaration: inspectImport,
      ImportExpression(node) {
        if (isAstNode(node.source) && isStringLiteral(node.source)) {
          inspectImport(node);
        }
      },
      MemberExpression(node) {
        if (node.computed) return;
        for (const entry of activeGlobalMembers) {
          if (isOwnedMemberPath(node, entry.object, entry.memberPath)) {
            reportUnownedUse(context, node, entry);
          }
        }
      },
      CallExpression(node) {
        if (activeHeaders.length > 0) {
          checkHeaderCall(node, activeHeaders, context);
        }
      },
      Property(node) {
        if (activeHeaders.length === 0) return;
        const key = staticPropertyKey(node);
        if (!key) return;
        for (const entry of activeHeaders) {
          if (matchesHeaderName(key, entry.names)) {
            reportUnownedUse(context, node, entry);
          }
        }
      },
    };
  },
};
