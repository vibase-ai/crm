# Vibase marketing site

The source of https://vibase.ai (Astro, a static site, no Starlight). The docs are a separate site, `packages/docs` (https://docs.vibase.ai).

Pages: `/` (home), `/get-started` (deploy, claim, connect the CLI), `/blog`. The toolbar links Blog, Docs, GitHub and Get started; shared URLs are in `src/links.ts`.

```bash
pnpm -C packages/site dev
pnpm -C packages/site typecheck
pnpm -C packages/site build
```

## Blog

A post is a Markdown file in `src/posts/` with `title`, `date` (YYYY-MM-DD) and optional `description` front matter. The file name is the slug: `src/posts/hello.md` is served at `/blog/hello`. Set `draft: true` to keep it out of the build.

## Deploy

Cloudflare Pages project `vibase-site`, direct uploads, serving the apex `vibase.ai` (and `www`). Like the docs, deploy with a Wrangler login that has Pages access:

```bash
pnpm -C packages/site build
pnpm -C packages/server-d1 exec wrangler --cwd ../site pages deploy dist --project-name vibase-site --branch main --commit-dirty=true
```

`public/_headers` keeps the `*.pages.dev` copy out of search.
