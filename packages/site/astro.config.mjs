import { defineConfig } from 'astro/config'

// The marketing site at the domain root. The docs are a separate site (packages/docs, docs.vibase.ai).
export default defineConfig({
  site: process.env.SITE_URL || 'https://vibase.ai',
  output: 'static',
  trailingSlash: 'ignore',
})
