import type { MarkdownInstance } from 'astro'

// Blog posts are Markdown files in src/posts/. The file name is the URL slug (src/posts/hello.md is /blog/hello/).
// Front matter: `title` and `date` (YYYY-MM-DD) are required; `description` (the search snippet and the RSS summary,
// about 150 characters), `updated` (YYYY-MM-DD), `author`, `image` (a path under public/: the cover shown under the
// title and the social card, 1200x630 or 16:9) and `imageAlt` (its description) are optional. Set `draft: true` to keep a post out of the build.
interface Frontmatter {
  title: string
  date: string
  description?: string
  updated?: string
  author?: string
  image?: string
  imageAlt?: string
  draft?: boolean
}

export interface Post {
  slug: string
  title: string
  date: Date
  updated?: Date
  description?: string
  author?: string
  image?: string
  imageAlt?: string
  Content: MarkdownInstance<Frontmatter>['Content']
}

const files = import.meta.glob<MarkdownInstance<Frontmatter>>('./posts/*.md', { eager: true })

function parseDate(value: string, field: string, path: string): Date {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`${path}: front matter ${field} is not a date (YYYY-MM-DD)`)
  return date
}

export const posts: Post[] = Object.entries(files)
  .filter(([, file]) => !file.frontmatter.draft)
  .map(([path, file]) => {
    const { title, date, updated, description, author, image, imageAlt } = file.frontmatter
    if (!title || !date) throw new Error(`${path}: front matter needs title and date`)
    return {
      slug: path.replace(/^.*\/(.*)\.md$/, '$1'),
      title,
      date: parseDate(date, 'date', path),
      updated: updated ? parseDate(updated, 'updated', path) : undefined,
      description,
      author,
      image,
      imageAlt,
      Content: file.Content,
    }
  })
  .sort((a, b) => b.date.getTime() - a.date.getTime())
