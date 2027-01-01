import { defineConfig } from 'vite-plus'

export default defineConfig({
  test: {
    include: ['.github/actions/**/*.e2e.test.ts', 'js/**/*.e2e.test.{ts,tsx}'],
  },
})
