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
  // Fail the build if the package as published would resolve wrongly.
  // publint errors already set a failing exit code. attw only warns by
  // default, and its default 'esm-only' profile skips the require() path.
  publint: true,
  attw: { profile: 'node16', level: 'error' },
})
