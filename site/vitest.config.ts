import { getViteConfig } from 'astro/config'

export default getViteConfig({
  test: {
    env: { BASE_URL: process.env.ASTRO_BASE_PATH ?? '/' },
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
  },
})
