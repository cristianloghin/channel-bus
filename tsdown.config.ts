import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  // Writes main/module/types/exports in package.json from the actual build
  // output, so the manifest can't drift from dist/ again.
  exports: true,
  // Fail loudly if the package as published would resolve wrongly.
  publint: true,
  attw: true,
})
