import {
  type AntidriftEslintConfig,
  type CreateEslintConfigOptions,
  createEslintConfig,
  eslintPreset,
  eslintTypedPreset,
} from "./eslint-config/index.js";
import {
  type AntidriftOxlintConfig,
  type AntidriftPresetName,
  type AntidriftPresetSelection,
  type AntidriftRuleEntry,
  type AntidriftRuleSeverity,
  type CreateOxlintConfigOptions,
  allRules,
  astOnlyPreset,
  astOnlyRules,
  createOxlintConfig,
  oxlintPreset,
  presetRuleNames,
  presetRules,
  recommendedRules,
  typedRuleNames,
  typedRules,
} from "./oxlint-config/index.js";
import {
  type AntidriftRuleModule,
  antidriftPlugin,
  rules,
} from "./oxlint-plugin/index.js";

export {
  type AntidriftEslintConfig,
  type AntidriftOxlintConfig,
  type AntidriftPresetName,
  type AntidriftPresetSelection,
  type AntidriftRuleEntry,
  type AntidriftRuleModule,
  type AntidriftRuleSeverity,
  type CreateEslintConfigOptions,
  type CreateOxlintConfigOptions,
  allRules,
  antidriftPlugin,
  astOnlyPreset,
  astOnlyRules,
  createEslintConfig,
  createOxlintConfig,
  eslintPreset,
  eslintTypedPreset,
  oxlintPreset,
  presetRuleNames,
  presetRules,
  recommendedRules,
  rules,
  typedRuleNames,
  typedRules,
};

export default antidriftPlugin;
