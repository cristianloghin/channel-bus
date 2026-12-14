import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Exposes globalThis.gc so leak tests can force a collection.
    execArgv: ['--expose-gc'],
  },
})
