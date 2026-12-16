import rss from '@astrojs/rss'
import type { APIRoute } from 'astro'
import { posts } from '../../posts'

export const GET: APIRoute = ({ site }) =>
  rss({
    title: 'Vibase blog',
    description: 'News and writing from the Vibase team.',
    site: site!,
    trailingSlash: true,
    items: posts.map((post) => ({
      title: post.title,
      description: post.description,
      pubDate: post.date,
      link: `/blog/${post.slug}/`,
    })),
  })
