import {
  productionContract,
  validateBindings,
} from "./production-candidate/policy.mjs";
export function recoverySourceScope(productionConfig) {
  if (productionConfig === undefined) {
    return { environment: "staging", projectRef: "qlwmpfdvctjutstrfloo" };
  }
  const contract = productionContract(productionConfig.anchors);
  validateBindings(contract, productionConfig.observed);
  return {
    environment: "production",
    projectRef: contract.production.projectRef,
  };
}
export function matchesRecoveryManifest(manifest, productionConfig) {
  const scope = recoverySourceScope(productionConfig);
  return manifest?.environment === scope.environment &&
    manifest.source?.supabase === scope.projectRef;
}
