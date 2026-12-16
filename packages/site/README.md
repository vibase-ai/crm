# Vibase marketing site

The source of https://vibase.ai (Astro, a static site, no Starlight). The docs are a separate site, `packages/docs` (https://docs.vibase.ai).

Pages: `/` (home), `/get-started` (deploy, claim, connect the CLI), `/blog`. The toolbar links Blog, Docs, GitHub and Get started; shared URLs are in `src/links.ts`.

```bash
pnpm -C packages/site dev
pnpm -C packages/site typecheck
pnpm -C packages/site build
```

## Blog

A post is a Markdown file in `src/posts/`; the file name is the slug (`src/posts/hello.md` is served at `/blog/hello/`).

```yaml
---
title: Hello            # required
date: 2026-12-16        # required, YYYY-MM-DD
description: ...        # the search snippet and RSS summary, about 150 characters
updated: 2026-12-20     # optional
author: ...             # optional
image: /blog/hello.jpg  # optional cover under public/ (shown under the title and used as the social card, 16:9); defaults to the logo card
imageAlt: ...          # describes the image
draft: true             # optional, keeps it out of the build
---
```

## Search

Every page has a title, description, canonical URL and social card tags. The build also writes `sitemap-index.xml` (`@astrojs/sitemap`), `robots.txt` pointing to it, and the feed `/blog/rss.xml` (`@astrojs/rss`). Posts carry `BlogPosting` structured data and article tags; the home page carries `Organization` and `WebSite`. URLs end in a slash (`trailingSlash: 'always'`), matching how Pages serves them. After the first deploy, submit `https://vibase.ai/sitemap-index.xml` in Google Search Console.

## Deploy

Cloudflare Pages project `vibase-site`, direct uploads, serving the apex `vibase.ai` (and `www`). Like the docs, deploy with a Wrangler login that has Pages access:

```bash
pnpm -C packages/site build
pnpm -C packages/server-d1 exec wrangler --cwd ../site pages deploy dist --project-name vibase-site --branch main --commit-dirty=true
```

The project was created once with `wrangler pages project create vibase-site --production-branch main --force` (run with `--cwd ../site` like the deploy). Wrangler 4.16x otherwise tries to turn an Astro folder into a Worker, runs `astro add cloudflare` and edits `package.json`. Don't pass `--force` again; `pages deploy` goes straight to Pages.

`public/_headers` keeps the `*.pages.dev` copy out of search.
