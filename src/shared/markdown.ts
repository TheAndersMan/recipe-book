import yaml from 'js-yaml'
import { headingText, isHeading, type Recipe } from './types'

/**
 * The recipe file format: markdown with YAML frontmatter. Shared by the Mac
 * app and the phone app, and it has to be: sync compares recipes by hashing
 * this text, so if the two serialized differently, every edit would look like
 * a change on both sides.
 */

interface Frontmatter {
  title?: string
  folder?: string
  favorite?: boolean
  source_url?: string
  source_name?: string
  image_url?: string
  yield?: string
  prep_time?: string
  cook_time?: string
  total_time?: string
  tags?: string[]
  saved_at?: string
  extracted_by?: string
  sync_id?: string
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  return slug || 'recipe'
}

export function toMarkdown(recipe: Recipe): string {
  const frontmatter: Frontmatter = {
    title: recipe.title,
    folder: recipe.folder,
    // Only written when true, so unstarred files stay clean.
    favorite: recipe.favorite ? true : undefined,
    source_url: recipe.sourceUrl,
    source_name: recipe.sourceName,
    image_url: recipe.imageUrl,
    yield: recipe.yield,
    prep_time: recipe.prepTime,
    cook_time: recipe.cookTime,
    total_time: recipe.totalTime,
    tags: recipe.tags.length ? recipe.tags : undefined,
    saved_at: recipe.savedAt,
    extracted_by: recipe.extractedBy,
    sync_id: recipe.syncId
  }

  for (const key of Object.keys(frontmatter) as (keyof Frontmatter)[]) {
    if (frontmatter[key] === undefined) delete frontmatter[key]
  }

  const head = yaml.dump(frontmatter, { lineWidth: 0, quotingType: '"' }).trimEnd()
  const body: string[] = [`---\n${head}\n---`, '']

  if (recipe.description) body.push(recipe.description, '')

  body.push('## Ingredients', '')
  body.push(...listBlock(recipe.ingredients, 'bullet'))
  body.push('')

  body.push('## Instructions', '')
  body.push(...listBlock(recipe.instructions, 'ordered'))

  if (recipe.notes) body.push('', '## Notes', '', recipe.notes)

  return `${body.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

function listBlock(entries: string[], style: 'bullet' | 'ordered'): string[] {
  const out: string[] = []
  let n = 1

  for (const entry of entries) {
    const flat = entry.replace(/\s*\n\s*/g, ' ').trim()
    if (!flat) continue

    if (isHeading(flat)) {
      if (out.length) out.push('')
      out.push(`### ${headingText(flat)}`, '')
      n = 1
      continue
    }

    out.push(style === 'ordered' ? `${n++}. ${flat}` : `- ${flat}`)
  }

  return out
}

export function parseMarkdown(raw: string, id: string): Recipe {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  const frontmatter: Frontmatter = match ? ((yaml.load(match[1]) as Frontmatter) ?? {}) : {}
  const body = match ? match[2] : raw

  const sections = splitSections(body)

  return {
    id,
    title: frontmatter.title?.trim() || id,
    folder: frontmatter.folder?.toString().trim() || undefined,
    favorite: frontmatter.favorite === true,
    description: sections.intro || undefined,
    ingredients: parseList(sections.Ingredients ?? ''),
    instructions: parseList(sections.Instructions ?? ''),
    prepTime: frontmatter.prep_time,
    cookTime: frontmatter.cook_time,
    totalTime: frontmatter.total_time,
    // Also applied on read, so recipes saved before yields were labelled pick
    // it up without needing their files rewritten.
    yield: normalizeYield(frontmatter.yield),
    sourceUrl: frontmatter.source_url,
    sourceName: frontmatter.source_name,
    imageUrl: frontmatter.image_url,
    notes: sections.Notes || undefined,
    tags: Array.isArray(frontmatter.tags) ? frontmatter.tags.map(String) : [],
    savedAt: frontmatter.saved_at ?? new Date(0).toISOString(),
    extractedBy: (frontmatter.extracted_by as Recipe['extractedBy']) ?? 'manual',
    syncId: frontmatter.sync_id ? String(frontmatter.sync_id) : undefined
  }
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const SYNC_ID_LINE = /^sync_id:\s*["']?([a-z0-9]+)["']?\s*$/m

/**
 * Read with a regex rather than a YAML parse, on purpose: a hand edit that
 * breaks some other frontmatter line must not make a recipe look deleted to
 * sync, which is what losing its id would do.
 */
export function readSyncId(raw: string): string | undefined {
  const frontmatter = FRONTMATTER.exec(raw)
  return frontmatter ? SYNC_ID_LINE.exec(frontmatter[1])?.[1] : undefined
}

/**
 * Sets the sync id by editing that one line, leaving the rest of the file
 * byte-for-byte as it was — giving existing recipes an id shouldn't reformat
 * files that may have been edited by hand.
 */
export function withSyncId(raw: string, syncId: string): string {
  const frontmatter = FRONTMATTER.exec(raw)
  if (!frontmatter) return `---\nsync_id: ${syncId}\n---\n\n${raw}`

  const head = frontmatter[1]
  const nextHead = SYNC_ID_LINE.test(head)
    ? head.replace(SYNC_ID_LINE, `sync_id: ${syncId}`)
    : `${head}\nsync_id: ${syncId}`
  const newline = frontmatter[0].includes('\r\n') ? '\r\n' : '\n'
  return `---${newline}${nextHead}${newline}---${newline}${raw.slice(frontmatter[0].length)}`
}

/** Splits the body on `## ` headings; text before the first one is the intro. */
function splitSections(body: string): Record<string, string> {
  const sections: Record<string, string> = {}
  let current = 'intro'
  let buffer: string[] = []

  const flush = (): void => {
    sections[current] = buffer.join('\n').trim()
    buffer = []
  }

  for (const line of body.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      flush()
      current = heading[1]
      continue
    }
    buffer.push(line)
  }
  flush()

  return sections
}

function parseList(section: string): string[] {
  const out: string[] = []

  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue

    const heading = /^###\s+(.+)$/.exec(trimmed)
    if (heading) {
      out.push(`# ${heading[1].trim()}`)
      continue
    }

    out.push(trimmed.replace(/^(?:\d+[.)]|[-*])\s+/, ''))
  }

  return out
}

/**
 * `recipeYield` is frequently a bare number — schema.org treats that as the
 * serving count, but "16" on its own next to the cook time reads as nothing at
 * all. Label it, unless the site already told us what the number counts
 * ("24 cookies", "1 loaf", "Serves 4"), in which case leave its wording alone.
 */
export function normalizeYield(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = String(value).replace(/\s+/g, ' ').trim()
  if (!raw) return undefined

  // A number, or a range of them: "4", "4-6", "4 to 6", "1.5".
  const bareNumber = /^\d+(?:[.,]\d+)?(?:\s*(?:-|–|—|to)\s*\d+(?:[.,]\d+)?)?$/i
  if (!bareNumber.test(raw)) return raw

  return raw === '1' ? '1 serving' : `${raw} servings`
}

/** How sync reads a title out of a recipe file and makes a renamed copy of one. */
export const markdownCodec = {
  title: (content: string): string => parseMarkdown(content, 'recipe').title,
  copyAs: (content: string, syncId: string, title: string): string =>
    toMarkdown({ ...parseMarkdown(content, 'recipe'), title, syncId })
}
