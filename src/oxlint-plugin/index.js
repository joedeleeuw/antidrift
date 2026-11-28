import packageMetadata from "../../package.json" with { type: "json" };
import { unknownInputMustBeDecodedRule } from "./portable/boundary-schema.js";
import confineOwnerRule from "./portable/confine-owner.js";
import {
  noExplicitTypeArgumentsOnOwnedApiRule,
  requireConvexReturnValidatorRule,
} from "./portable/convex-and-sql.js";
import enforceLayerDirectionRule from "./portable/enforce-layer-direction.js";
import {
  noClosedStringParameterRule,
  noPassThroughParametersRule,
  noServiceConstructorImportsRule,
  noWrappingFunctionsRule,
} from "./portable/function-boundaries.js";
import iconButtonRequiresTooltipRule from "./portable/icon-button-requires-tooltip.js";
import noAdhocLoaderRule from "./portable/no-adhoc-loader.js";
import noAnemicErrorsRule from "./portable/no-anemic-errors.js";
import noAsyncArrayMethodRule from "./portable/no-async-array-method.js";
import noAsyncIoHazardRule from "./portable/no-async-io-hazard.js";
import noAuthTokenInWebStorageRule from "./portable/no-auth-token-in-web-storage.js";
import noAwaitedBuilderUnionRule from "./portable/no-awaited-builder-union.js";
import noCatchSubstituteRule from "./portable/no-catch-substitute.js";
import noCompatNamesRule from "./portable/no-compat-names.js";
import noDialogTriggerMenuItemRule from "./portable/no-dialog-trigger-menu-item.js";
import noDisabledTooltipTriggerRule from "./portable/no-disabled-tooltip-trigger.js";
import ruleNoDuplicatedConditionalClassnames from "./portable/no-duplicated-conditional-classnames.js";
import noEagerSingletonRule from "./portable/no-eager-singleton.js";
import noErrorTextClassificationRule from "./portable/no-error-text-classification.js";
import ruleNoFallbackChain from "./portable/no-fallback-chain.js";
import noHandrolledResourceLifecycleCellsRule from "./portable/no-handrolled-resource-lifecycle-cells.js";
import noHostPathLiteralRule from "./portable/no-host-path-literal.js";
import noInlineStyleColorsRule from "./portable/no-inline-style-colors.js";
import { noAppeasementErasureRule } from "./portable/no-known-value-widening.js";
import noOmittedPropRespreadRule from "./portable/no-omitted-prop-respread.js";
import noPathPrefixContainmentRule from "./portable/no-path-prefix-containment.js";
import noPhysicalPropertiesRule from "./portable/no-physical-properties.js";
import noPortalUnderInteractiveAncestorRule from "./portable/no-portal-under-interactive-ancestor.js";
import { noQueryEnvelopeLeakRule } from "./portable/no-query-envelope-leak.js";
import noRawTouchablesRule from "./portable/no-raw-touchables.js";
import noRelativeCrossPackageImportsRule from "./portable/no-relative-cross-package-imports.js";
import ruleNoSentinelAbsenceFallback from "./portable/no-sentinel-absence-fallback.js";
import noSilentSchemaDefaultRule from "./portable/no-silent-schema-default.js";
import noStaticDevtoolsImportRule from "./portable/no-static-devtools-import.js";
import noTimingSafeEqualLengthOracleRule from "./portable/no-timing-safe-equal-length-oracle.js";
import noUnboundWidgetCaptureRule from "./portable/no-unbound-widget-capture.js";
import noUnboundedOrUnindexedSqlRule from "./portable/no-unbounded-or-unindexed-sql.js";
import noUnlistedExternalImportsRule from "./portable/no-unlisted-external-imports.js";
import noUnsafeInnerHtmlRule from "./portable/no-unsafe-inner-html.js";
import noUnsanitizedHrefRule from "./portable/no-unsanitized-href.js";
import noVagueNamesRule from "./portable/no-vague-names.js";
import optionalInputEarnsOptionalityRule from "./portable/optional-input-earns-optionality.js";
import { noQueryJoinOrTreeReshapeRule } from "./portable/query-join-checks.js";
import {
  noExternalDecodeInTsxRule,
  noHooklessUseFunctionRule,
  noImpureRenderCallRule,
} from "./portable/react-render-hygiene.js";
import requireBoundedBodyReadRule from "./portable/require-bounded-body-read.js";
import requireEffectDepsRule from "./portable/require-effect-deps.js";
import requireExhaustivePanicRule from "./portable/require-exhaustive-panic.js";
import requireFetchTimeoutRule from "./portable/require-fetch-timeout.js";
import requireFunctionReplacerRule from "./portable/require-function-replacer.js";
import requireQueryKeyFactoryRule from "./portable/require-query-key-factory.js";
import requireQuerySignalRule from "./portable/require-query-signal.js";
import requireSafeWindowOpenRule from "./portable/require-safe-window-open.js";
import requireSecureDocumentResponseRule from "./portable/require-secure-document-response.js";
import requireStableSnapshotRule from "./portable/require-stable-snapshot.js";
import requireStreamReaderDisposalRule from "./portable/require-stream-reader-disposal.js";
import { noRedundantSchemaParseRule } from "./portable/schema-reparse-checks.js";
import {
  noRedundantGuardRule,
  noReexportOnlyModuleRule,
  reactMaxComponentPropsRule,
} from "./portable/simplicity-and-caps.js";
import {
  noAppeasementCastRule,
  noContractAppeasementProjectionRule,
  validTypePredicateRule,
} from "./portable/type-contracts.js";
import {
  noHypotheticalSeamRule,
  noUnresolvedDependencyTypesRule,
} from "./portable/type-fork-checks.js";
import { noStructuralTypeForkRule } from "./portable/type-forks.js";
import { isRuleFile, scopeProperties } from "./shared/rule-scope.js";

function withRuleScope(rule) {
  const existingSchema = Array.isArray(rule.meta?.schema)
    ? rule.meta.schema
    : [];
  const firstSchema = existingSchema[0];
  const mergedSchema =
    firstSchema && typeof firstSchema === "object"
      ? [
          {
            ...firstSchema,
            properties: {
              ...scopeProperties,
              ...firstSchema.properties,
            },
          },
          ...existingSchema.slice(1),
        ]
      : [
          {
            type: "object",
            properties: scopeProperties,
            additionalProperties: false,
          },
        ];

  return {
    ...rule,
    meta: {
      ...rule.meta,
      schema: mergedSchema,
    },
    create(context) {
      if (!isRuleFile(context)) return {};
      return rule.create(context);
    },
  };
}

const rawRules = {
  "confine-owner": confineOwnerRule,
  "enforce-layer-direction": enforceLayerDirectionRule,
  "icon-button-requires-tooltip": iconButtonRequiresTooltipRule,
  "no-adhoc-loader": noAdhocLoaderRule,
  "no-anemic-errors": noAnemicErrorsRule,
  "no-appeasement-cast": noAppeasementCastRule,
  "no-appeasement-erasure": noAppeasementErasureRule,
  "no-async-array-method": noAsyncArrayMethodRule,
  "no-async-io-hazard": noAsyncIoHazardRule,
  "no-auth-token-in-web-storage": noAuthTokenInWebStorageRule,
  "no-awaited-builder-union": noAwaitedBuilderUnionRule,
  "no-catch-substitute": noCatchSubstituteRule,
  "no-closed-string-parameter": noClosedStringParameterRule,
  "no-compat-names": noCompatNamesRule,
  "no-contract-appeasement-projection": noContractAppeasementProjectionRule,
  "no-dialog-trigger-menu-item": noDialogTriggerMenuItemRule,
  "no-disabled-tooltip-trigger": noDisabledTooltipTriggerRule,
  "no-duplicated-conditional-classnames":
    ruleNoDuplicatedConditionalClassnames(),
  "no-eager-singleton": noEagerSingletonRule,
  "no-error-text-classification": noErrorTextClassificationRule,
  "no-explicit-type-arguments-on-owned-api":
    noExplicitTypeArgumentsOnOwnedApiRule,
  "no-external-decode-in-tsx": noExternalDecodeInTsxRule,
  "no-fallback-chain": ruleNoFallbackChain(),
  "no-handrolled-resource-lifecycle-cells":
    noHandrolledResourceLifecycleCellsRule,
  "no-hookless-use-function": noHooklessUseFunctionRule,
  "no-host-path-literal": noHostPathLiteralRule,
  "no-hypothetical-seam": noHypotheticalSeamRule,
  "no-impure-render-call": noImpureRenderCallRule,
  "no-inline-style-colors": noInlineStyleColorsRule,
  "no-omitted-prop-respread": noOmittedPropRespreadRule,
  "no-pass-through-parameters": noPassThroughParametersRule,
  "no-path-prefix-containment": noPathPrefixContainmentRule,
  "no-physical-properties": noPhysicalPropertiesRule,
  "no-portal-under-interactive-ancestor": noPortalUnderInteractiveAncestorRule,
  "no-query-envelope-leak": noQueryEnvelopeLeakRule,
  "no-query-join-or-tree-reshape": noQueryJoinOrTreeReshapeRule,
  "no-raw-touchables": noRawTouchablesRule,
  "no-redundant-guard": noRedundantGuardRule,
  "no-redundant-schema-parse": noRedundantSchemaParseRule,
  "no-reexport-only-module": noReexportOnlyModuleRule,
  "no-relative-cross-package-imports": noRelativeCrossPackageImportsRule,
  "no-sentinel-absence-fallback": ruleNoSentinelAbsenceFallback(),
  "no-service-constructor-imports": noServiceConstructorImportsRule,
  "no-silent-schema-default": noSilentSchemaDefaultRule,
  "no-static-devtools-import": noStaticDevtoolsImportRule,
  "no-structural-type-fork": noStructuralTypeForkRule,
  "no-timing-safe-equal-length-oracle": noTimingSafeEqualLengthOracleRule,
  "no-unbound-widget-capture": noUnboundWidgetCaptureRule,
  "no-unbounded-or-unindexed-sql": noUnboundedOrUnindexedSqlRule,
  "no-unlisted-external-imports": noUnlistedExternalImportsRule,
  "no-unresolved-dependency-types": noUnresolvedDependencyTypesRule,
  "no-unsafe-inner-html": noUnsafeInnerHtmlRule,
  "no-unsanitized-href": noUnsanitizedHrefRule,
  "no-vague-names": noVagueNamesRule,
  "no-wrapping-functions": noWrappingFunctionsRule,
  "optional-input-earns-optionality": optionalInputEarnsOptionalityRule,
  "react-max-component-props": reactMaxComponentPropsRule,
  "require-bounded-body-read": requireBoundedBodyReadRule,
  "require-convex-return-validator": requireConvexReturnValidatorRule,
  "require-effect-deps": requireEffectDepsRule,
  "require-exhaustive-panic": requireExhaustivePanicRule,
  "require-fetch-timeout": requireFetchTimeoutRule,
  "require-function-replacer": requireFunctionReplacerRule,
  "require-query-key-factory": requireQueryKeyFactoryRule,
  "require-query-signal": requireQuerySignalRule,
  "require-safe-window-open": requireSafeWindowOpenRule,
  "require-secure-document-response": requireSecureDocumentResponseRule,
  "require-stable-snapshot": requireStableSnapshotRule,
  "require-stream-reader-disposal": requireStreamReaderDisposalRule,
  "unknown-input-must-be-decoded": unknownInputMustBeDecodedRule,
  "valid-type-predicate": validTypePredicateRule,
};

export const rules = Object.fromEntries(
  Object.entries(rawRules).map(([name, rule]) => [name, withRuleScope(rule)])
);

export const antidriftPlugin = {
  meta: {
    name: "antidrift",
    version: packageMetadata.version,
  },
  rules,
};

export default antidriftPlugin;
