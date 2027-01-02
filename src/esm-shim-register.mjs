// Compatibility no-op entry for existing AGY MCP configs that still launch:
//   node --import ./src/esm-shim-register.mjs ./src/server.mjs
// The independent kernel requires no ESM loader shim; new installations use src/boot.mjs.
export {};
