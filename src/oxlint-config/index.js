import { rules } from "../oxlint-plugin/index.js";
import {
  coreRuleNames,
  presetRuleNames,
  selectAntidriftRules,
  toRuleMap,
  typedRuleNameSet,
  typedRuleNames,
} from "./select-rules.js";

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

export { presetRuleNames, typedRuleNames };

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
