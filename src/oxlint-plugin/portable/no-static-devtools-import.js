import { isRuleFile, scopeProperties } from "../shared/rule-scope.js";
import { isTypeOnlyModule } from "../shared/scope.js";

const DEVTOOLS_PACKAGES = new Set([
  "@tanstack/react-devtools",
  "@tanstack/react-query-devtools",
  "@tanstack/react-router-devtools",
  "@tanstack/react-table-devtools",
]);
const BARE_DEVTOOLS_PACKAGE_RE =
  /^(?:@[^/]+\/)?[\w-]*devtools(?:\/[\w-]+)*$|^@[^/]+\/[\w-]+\/devtools$/u;
export default {
  meta: {
    schema: [
      {
        type: "object",
        properties: {
          ...scopeProperties,
          modules: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],

    type: "problem",
    messages: {
      staticDevtoolsPackage:
        "Keep devtools package imports inside approved lazy-loaded devtools modules behind a dynamic import.",
      staticDevtoolsModule:
        "Keep devtools modules behind a dynamic import so route shells can mount before devtools code loads.",
    },
  },
  create(context) {
    if (!isRuleFile(context)) return {};

    return {
      ImportDeclaration(node) {
        const source = node.source?.value;
        if (typeof source !== "string" || isTypeOnlyModule(node)) {
          return;
        }
        if (
          DEVTOOLS_PACKAGES.has(source) ||
          (!source.startsWith(".") && BARE_DEVTOOLS_PACKAGE_RE.test(source))
        ) {
          context.report({ node, messageId: "staticDevtoolsPackage" });
          return;
        }
        if ((context.options[0]?.modules ?? []).includes(source)) {
          context.report({ node, messageId: "staticDevtoolsModule" });
        }
      },
    };
  },
};
