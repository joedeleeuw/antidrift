export type AntidriftPresetName =
  | "react-ui"
  | "convex"
  | "expo"
  | "effect"
  | "org";

export type AntidriftPresetSelection = AntidriftPresetName | "all";

export type AntidriftRuleSeverity = "off" | "warn" | "error" | 0 | 1 | 2;

export type AntidriftRuleEntry =
  | AntidriftRuleSeverity
  | [AntidriftRuleSeverity, ...unknown[]];

export declare const defaultIgnorePatterns: readonly string[];

export declare const typedRuleNames: readonly string[];

export declare const presetRuleNames: Readonly<
  Record<AntidriftPresetName, readonly string[]>
>;

export declare const presetRules: Readonly<
  Record<AntidriftPresetName, Readonly<Record<string, "error">>>
>;

export declare const recommendedRules: Readonly<Record<string, "error">>;

export declare const allRules: Readonly<Record<string, "error">>;

export declare const typedRules: Readonly<Record<string, "error">>;

export declare const astOnlyRules: Readonly<Record<string, "error">>;

export interface CreateOxlintConfigOptions {
  readonly pluginSpecifier?: string;
  readonly rules?: Readonly<Record<string, AntidriftRuleEntry>>;
  readonly ignorePatterns?: readonly string[];
  readonly typedRules?: boolean;
  readonly presets?: readonly AntidriftPresetSelection[];
}

export interface AntidriftOxlintConfig {
  readonly jsPlugins: string[];
  readonly rules: Record<string, AntidriftRuleEntry>;
  readonly ignorePatterns: string[];
}

export declare function createOxlintConfig(
  options?: CreateOxlintConfigOptions
): AntidriftOxlintConfig;

export declare const oxlintPreset: AntidriftOxlintConfig;

export declare const astOnlyPreset: AntidriftOxlintConfig;

export default oxlintPreset;
