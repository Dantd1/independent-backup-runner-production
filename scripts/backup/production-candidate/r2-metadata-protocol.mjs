// Portable exporter-side primitives; no Node imports or authority storage access.
export const R2_METADATA_PURPOSE = "r2-capacity-metadata-v1";
export const requireMetadata = (condition, code) => {
  if (!condition) throw Object.assign(Error(code), { safeCode: code });
};
