import rss from '@astrojs/rss'
import type { APIRoute } from 'astro'
import { EMAIL } from '../../links'
import { posts } from '../../posts'

// RSS 2.0 author fields take an email address, with the name in brackets.
const contact = (name: string) => `${EMAIL} (${name})`

export const GET: APIRoute = ({ site }) =>
  rss({
    title: 'Vibase blog',
    description: 'News and writing from the Vibase team.',
    site: site!,
    trailingSlash: true,
    customData: `<language>en</language><managingEditor>${contact('Vibase')}</managingEditor><webMaster>${contact('Vibase')}</webMaster>`,
    items: posts.map((post) => ({
      title: post.title,
      description: post.description,
      pubDate: post.date,
      link: `/blog/${post.slug}/`,
      author: contact(post.author ?? 'Vibase'),
    })),
  })
