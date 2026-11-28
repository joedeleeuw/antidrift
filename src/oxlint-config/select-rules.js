import { rules } from "../oxlint-plugin/index.js";

export const typedRuleNames = Object.freeze([
  "no-appeasement-cast",
  "no-appeasement-erasure",
  "no-closed-string-parameter",
  "no-compat-names",
  "no-contract-appeasement-projection",
  "no-explicit-type-arguments-on-owned-api",
  "no-hypothetical-seam",
  "no-pass-through-parameters",
  "no-query-envelope-leak",
  "no-redundant-schema-parse",
  "no-service-constructor-imports",
  "no-structural-type-fork",
  "no-unresolved-dependency-types",
  "no-wrapping-functions",
  "optional-input-earns-optionality",
  "react-max-component-props",
  "require-bounded-body-read",
  "unknown-input-must-be-decoded",
  "valid-type-predicate",
]);

export const presetRuleNames = Object.freeze({
  "react-ui": Object.freeze([
    "icon-button-requires-tooltip",
    "no-adhoc-loader",
    "no-dialog-trigger-menu-item",
    "no-disabled-tooltip-trigger",
    "no-duplicated-conditional-classnames",
    "no-inline-style-colors",
    "no-physical-properties",
    "no-portal-under-interactive-ancestor",
    "no-static-devtools-import",
  ]),
  convex: Object.freeze(["require-convex-return-validator"]),
  expo: Object.freeze(["no-raw-touchables", "no-unbound-widget-capture"]),
  effect: Object.freeze(["no-service-constructor-imports"]),
  org: Object.freeze(["no-vague-names"]),
});

const VALID_PRESET_NAMES = Object.keys(presetRuleNames);
const optInRuleNameSet = new Set(Object.values(presetRuleNames).flat());
export const typedRuleNameSet = new Set(typedRuleNames);

export function toRuleMap(ruleNames) {
  return Object.freeze(
    Object.fromEntries(
      ruleNames.map((ruleName) => [`antidrift/${ruleName}`, "error"])
    )
  );
}

export const coreRuleNames = Object.freeze(
  Object.keys(rules).filter((ruleName) => !optInRuleNameSet.has(ruleName))
);

export function selectAntidriftRules(options = {}) {
  const { presets = [], mode = "all" } = options;
  if (!Array.isArray(presets)) {
    throw new TypeError(
      `antidrift: 'presets' must be an array of preset names (${[...VALID_PRESET_NAMES, "all"].join(", ")}), received ${typeof presets}.`
    );
  }
  const selected = new Set(coreRuleNames);
  for (const preset of presets) {
    if (preset === "all") {
      for (const ruleName of Object.keys(rules)) selected.add(ruleName);
      continue;
    }
    if (typeof preset !== "string" || !Object.hasOwn(presetRuleNames, preset)) {
      throw new RangeError(
        `antidrift: unknown preset '${String(preset)}' in 'presets'; valid presets are ${[...VALID_PRESET_NAMES, "all"].join(", ")}.`
      );
    }
    for (const ruleName of presetRuleNames[preset]) selected.add(ruleName);
  }
  const filtered = [...selected].filter((ruleName) => {
    if (mode === "typed") return typedRuleNameSet.has(ruleName);
    if (mode === "ast") return !typedRuleNameSet.has(ruleName);
    return true;
  });
  return toRuleMap(filtered);
}
