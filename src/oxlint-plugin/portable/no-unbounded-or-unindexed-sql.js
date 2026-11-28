import {
  isRuleFile,
  ruleFilename,
  scopeProperties,
} from "../shared/rule-scope.js";
import {
  constInitializer,
  findVariable,
  isTestFile,
  staticPropertyName,
  unwrapAwaitedExpression,
  unwrapExpression,
} from "../shared/scope.js";

const EXPR_ORDER_BY_RE =
  /\bORDER\s+BY\b[\s\S]*?\b(?:COALESCE|IFNULL|NULLIF|NVL|REPLACE|LOWER|UPPER|TRIM|SUBSTR|SUBSTRING|CAST|DATE|DATETIME|STRFTIME)\s*\(/iu;
const GROUP_BY_RE = /\bGROUP\s+BY\b/iu;
const SELECT_START_RE = /^\s*(?:WITH\b[\s\S]+?)?SELECT\b/iu;
const AGGREGATE_ONLY_RE = /^\s*SELECT\s+(?:COUNT|SUM|MIN|MAX|AVG)\s*\(/iu;
const LIMIT_CLAUSE_RE = /\b(?:LIMIT|FETCH\s+FIRST)\b/iu;
const SQL_QUERY_METHOD_RE = /^(?:query|all|getAll|rows|prepare|useQuery)$/u;

function staticSqlText(node, sourceCode, depth = 0) {
  const expr = unwrapExpression(node);
  if (!expr || depth > 4) return null;
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  if (expr.type === "TemplateLiteral") {
    return expr.quasis
      .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
      .join(" ? ");
  }
  if (expr.type === "Identifier") {
    const init = constInitializer(sourceCode, expr);
    return init ? staticSqlText(init, sourceCode, depth + 1) : null;
  }
  return null;
}

function extractSqlFromNode(node, sourceCode) {
  if (node.type === "TaggedTemplateExpression") {
    const tag =
      node.tag?.type === "Identifier"
        ? node.tag.name
        : staticPropertyName(node.tag);
    if (!/^(?:sql|tx|trx|db)$/iu.test(tag)) return null;
    return node.quasi.quasis
      .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
      .join(" ? ");
  }
  if (node.type === "CallExpression") {
    const method =
      node.callee?.type === "Identifier"
        ? node.callee.name
        : staticPropertyName(node.callee);
    if (!SQL_QUERY_METHOD_RE.test(method)) return null;
    return staticSqlText(node.arguments[0], sourceCode);
  }
  return null;
}

function stripSqlCommentsAndStrings(sql) {
  return sql
    .replaceAll(/--[^\n]*/gu, " ")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, " ")
    .replaceAll(/'(?:''|[^'])*'/gu, "''");
}

function topLevelSqlSegment(sql) {
  let depth = 0;
  let out = "";
  for (const ch of sql) {
    if (ch === "(") {
      depth += 1;
      out += "(";
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += ")";
    } else if (depth === 0) {
      out += ch;
    } else {
      out += " ";
    }
  }
  return out;
}

function bindingForQueryExpr(node, sourceCode) {
  let cur = node;
  for (let step = 0; cur?.parent && step < 6; step += 1) {
    const parent = cur.parent;
    if (
      parent.type === "VariableDeclarator" &&
      parent.id?.type === "Identifier"
    ) {
      return findVariable(sourceCode, parent.id);
    }
    if (
      parent.type === "AwaitExpression" ||
      parent.type === "CallExpression" ||
      parent.type === "MemberExpression" ||
      parent.type === "ChainExpression"
    ) {
      cur = parent;
      continue;
    }
    break;
  }
  return null;
}

function findPostQueryTransform(binding) {
  if (!binding) return null;
  for (const ref of binding.references) {
    if (!ref.isRead()) continue;
    let cur = ref.identifier;
    while (
      cur.parent?.type === "MemberExpression" &&
      cur.parent.object === cur
    ) {
      const prop = staticPropertyName(cur.parent);
      if (prop === "slice" || prop === "filter") {
        const call = cur.parent.parent;
        if (call?.type === "CallExpression" && call.callee === cur.parent) {
          return { method: prop, node: call };
        }
      }
      if (prop === "data" || prop === "results" || prop === "rows") {
        cur = cur.parent;
        continue;
      }
      break;
    }
  }
  return null;
}

function inspectSqlNode(node, context, allowIndexed) {
  const sourceCode = context.sourceCode;
  const rawSql = extractSqlFromNode(node, sourceCode);
  if (!rawSql) return;
  const cleaned = stripSqlCommentsAndStrings(rawSql);
  if (!SELECT_START_RE.test(cleaned)) return;
  const outer = topLevelSqlSegment(cleaned);

  if (
    !GROUP_BY_RE.test(outer) &&
    EXPR_ORDER_BY_RE.test(cleaned) &&
    !allowIndexed.some((allowed) =>
      cleaned.toLowerCase().includes(allowed.toLowerCase())
    )
  ) {
    context.report({
      node,
      message:
        "`ORDER BY` wraps a column in a scalar expression/function (`COALESCE`, `LOWER`, `CAST`, ...), defeating B-tree index ordering; use `NULLS LAST`/`NULLS FIRST` or normalize on write.",
    });
  }

  if (AGGREGATE_ONLY_RE.test(cleaned) && !GROUP_BY_RE.test(outer)) return;
  const hasLimit = LIMIT_CLAUSE_RE.test(outer);
  const binding = bindingForQueryExpr(
    unwrapAwaitedExpression(node),
    sourceCode
  );
  const transform = findPostQueryTransform(binding);
  if (!transform) return;

  if (!hasLimit && transform.method === "slice") {
    context.report({
      node: transform.node,
      message:
        "Unbounded SQL `SELECT` is truncated with `.slice(...)` in JS; push `LIMIT` into SQL so the database stops scanning early.",
    });
  } else if (hasLimit && transform.method === "filter") {
    context.report({
      node: transform.node,
      message:
        "SQL `SELECT ... LIMIT` result is filtered with `.filter(...)` in JS, causing short pages and wasted row budget; push the filter predicate into SQL `WHERE` before `LIMIT`.",
    });
  }
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow expression-wrapped SQL `ORDER BY` clauses that defeat B-tree indexes, unbounded `SELECT` queries truncated via `.slice()` in JS, and post-`LIMIT` `.filter()` calls in JS.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          allowIndexedOrderExpressions: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const filename = ruleFilename(context);
    if (!isRuleFile(context) || isTestFile(filename)) return {};
    const allowIndexed = context.options[0]?.allowIndexedOrderExpressions ?? [];
    return {
      TaggedTemplateExpression(node) {
        inspectSqlNode(node, context, allowIndexed);
      },
      CallExpression(node) {
        inspectSqlNode(node, context, allowIndexed);
      },
    };
  },
};
