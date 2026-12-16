import type { MarkdownInstance } from 'astro'

// Blog posts are Markdown files in src/posts/ with `title`, `date` (YYYY-MM-DD) and optional `description`
// front matter; the file name is the URL slug (src/posts/hello.md is /blog/hello). Set `draft: true` to hide one.
interface Frontmatter {
  title: string
  date: string
  description?: string
  draft?: boolean
}

export interface Post {
  slug: string
  title: string
  date: Date
  description?: string
  Content: MarkdownInstance<Frontmatter>['Content']
}

const files = import.meta.glob<MarkdownInstance<Frontmatter>>('./posts/*.md', { eager: true })

export const posts: Post[] = Object.entries(files)
  .filter(([, file]) => !file.frontmatter.draft)
  .map(([path, file]) => ({
    slug: path.replace(/^.*\/(.*)\.md$/, '$1'),
    title: file.frontmatter.title,
    date: new Date(file.frontmatter.date),
    description: file.frontmatter.description,
    Content: file.Content,
  }))
  .sort((a, b) => b.date.getTime() - a.date.getTime())
