/**
 * Ambient declarations for Vite-style asset imports used by the production source that
 * `tsconfig.test.json` typechecks transitively (it includes test/** but not src/**.d.ts).
 * Keep in sync with `src/main/db/assets.d.ts`; the two configs never load both at once.
 */
declare module "*?raw" {
  const source: string;
  export default source;
}
