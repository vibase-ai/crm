import { defineConfig } from 'astro/config'
import sitemap from '@astrojs/sitemap'

// The marketing site at the domain root. The docs are a separate site (packages/docs, docs.vibase.ai).
// Cloudflare Pages serves each page at its folder URL (/blog/), so every URL ends in a slash: links, canonicals and
// the sitemap all agree on one address per page.
export default defineConfig({
  site: process.env.SITE_URL || 'https://vibase.ai',
  output: 'static',
  trailingSlash: 'always',
  integrations: [sitemap()],
})
