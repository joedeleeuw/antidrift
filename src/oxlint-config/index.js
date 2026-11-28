import { rules } from "../oxlint-plugin/index.js";

const IGNORE_DIRS = [
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".output",
  ".nitro",
  ".tanstack",
  ".sst",
  ".vinxi",
  ".next",
  ".expo",
  ".wrangler",
  "_generated",
  ".agents",
  ".claude",
  ".sudocode",
  ".scratch",
  ".agent-sources",
  ".repos",
  "src-tauri/target",
  "src-tauri/gen",
];

export const defaultIgnorePatterns = Object.freeze([
  ...IGNORE_DIRS.flatMap((dir) => [`${dir}/**`, `**/${dir}/**`]),
  "**/*.gen.*",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
  "**/*.tsbuildinfo",
]);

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
const typedRuleNameSet = new Set(typedRuleNames);

function toRuleMap(ruleNames) {
  return Object.freeze(
    Object.fromEntries(
      ruleNames.map((ruleName) => [`antidrift/${ruleName}`, "error"])
    )
  );
}

const coreRuleNames = Object.freeze(
  Object.keys(rules).filter((ruleName) => !optInRuleNameSet.has(ruleName))
);

export const presetRules = Object.freeze(
  Object.fromEntries(
    Object.entries(presetRuleNames).map(([presetName, names]) => [
      presetName,
      toRuleMap(names),
    ])
  )
);

export const recommendedRules = toRuleMap(coreRuleNames);

export const allRules = toRuleMap(Object.keys(rules));

export const typedRules = toRuleMap(
  coreRuleNames.filter((ruleName) => typedRuleNameSet.has(ruleName))
);

export const astOnlyRules = toRuleMap(
  coreRuleNames.filter((ruleName) => !typedRuleNameSet.has(ruleName))
);

export function selectAntidriftRules(options = {}) {
  const { presets = [], mode = "all" } = options;
  const selected = new Set(coreRuleNames);
  for (const preset of presets) {
    if (preset === "all") {
      for (const ruleName of Object.keys(rules)) selected.add(ruleName);
      continue;
    }
    const presetList = presetRuleNames[preset];
    if (!presetList) {
      throw new RangeError(
        `antidrift: unknown preset '${String(preset)}' in 'presets'; valid presets are ${[...VALID_PRESET_NAMES, "all"].join(", ")}.`
      );
    }
    for (const ruleName of presetList) selected.add(ruleName);
  }
  const filtered = [...selected].filter((ruleName) => {
    if (mode === "typed") return typedRuleNameSet.has(ruleName);
    if (mode === "ast") return !typedRuleNameSet.has(ruleName);
    return true;
  });
  return toRuleMap(filtered);
}

export function createOxlintConfig(options = {}) {
  const {
    pluginSpecifier = "@joedeleeuw/antidrift",
    rules: ruleOverrides = {},
    ignorePatterns = [],
    typedRules: includeTyped = true,
    presets = [],
  } = options;
  const baseRules = selectAntidriftRules({
    presets,
    mode: includeTyped ? "all" : "ast",
  });
  return {
    jsPlugins: [pluginSpecifier],
    ignorePatterns: [...new Set([...defaultIgnorePatterns, ...ignorePatterns])],
    rules: {
      ...baseRules,
      ...ruleOverrides,
    },
  };
}

export const oxlintPreset = createOxlintConfig();

export const astOnlyPreset = createOxlintConfig({ typedRules: false });

export default oxlintPreset;
