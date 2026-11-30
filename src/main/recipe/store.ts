import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { newSyncId } from '../../shared/sync'
import { headingText, isHeading, type Recipe, type RecipeSummary } from '../../shared/types'
import { normalizeYield } from './html'

/**
 * Recipes live as markdown files with YAML frontmatter — greppable, printable,
 * editable in any editor, and they outlive this app. The file on disk is the
 * source of truth; there is no database.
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

export class RecipeStore {
  constructor(private dir: string) {}

  setDir(dir: string): void {
    this.dir = dir
  }

  getDir(): string {
    return this.dir
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true })
  }

  /** Absolute path of a recipe's file. */
  pathFor(id: string): string {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid recipe id: ${id}`)
    return join(this.dir, `${id}.md`)
  }

  async list(): Promise<RecipeSummary[]> {
    await this.ensureDir()
    const entries = await fs.readdir(this.dir)
    const summaries: RecipeSummary[] = []

    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue
      try {
        const recipe = await this.read(entry.replace(/\.md$/, ''))
        summaries.push({
          id: recipe.id,
          syncId: recipe.syncId,
          title: recipe.title,
          folder: recipe.folder,
          favorite: recipe.favorite,
          sourceName: recipe.sourceName,
          totalTime: recipe.totalTime,
          tags: recipe.tags,
          savedAt: recipe.savedAt
        })
      } catch {
        // A hand-edited file that no longer parses shouldn't break the list.
      }
    }

    return summaries.sort((a, b) => b.savedAt.localeCompare(a.savedAt))
  }

  async read(id: string): Promise<Recipe> {
    const raw = await fs.readFile(this.pathFor(id), 'utf8')
    return parseMarkdown(raw, id)
  }

  /** Saves under a fresh, non-colliding id derived from the title. */
  async create(recipe: Omit<Recipe, 'id'>): Promise<Recipe> {
    await this.ensureDir()
    const id = await this.uniqueId(slugify(recipe.title))
    const full: Recipe = { ...recipe, id, syncId: recipe.syncId ?? newSyncId() }
    await fs.writeFile(this.pathFor(id), toMarkdown(full), 'utf8')
    return full
  }

  /**
   * Overwrites in place, keeping the existing id. The sync id is carried over
   * from the file when the caller's copy predates it, so an edit never cuts a
   * recipe loose from its synced counterpart.
   */
  async update(recipe: Recipe): Promise<Recipe> {
    await this.ensureDir()
    const syncId =
      recipe.syncId ?? readSyncId(await this.readRaw(recipe.id).catch(() => '')) ?? newSyncId()
    const full: Recipe = { ...recipe, syncId }
    await fs.writeFile(this.pathFor(recipe.id), toMarkdown(full), 'utf8')
    return full
  }

  /** Every recipe file's id and untouched text — what sync works from. */
  async listRaw(): Promise<{ id: string; raw: string }[]> {
    await this.ensureDir()
    const files: { id: string; raw: string }[] = []
    for (const entry of (await fs.readdir(this.dir)).sort()) {
      if (!entry.endsWith('.md')) continue
      const id = entry.replace(/\.md$/, '')
      if (!/^[a-z0-9-]+$/.test(id)) continue
      files.push({ id, raw: await this.readRaw(id) })
    }
    return files
  }

  readRaw(id: string): Promise<string> {
    return fs.readFile(this.pathFor(id), 'utf8')
  }

  async writeRaw(id: string, raw: string): Promise<void> {
    await this.ensureDir()
    await fs.writeFile(this.pathFor(id), raw, 'utf8')
  }

  async remove(id: string): Promise<void> {
    await fs.rm(this.pathFor(id), { force: true })
  }

  /**
   * Retitling moves the file too, so the filename keeps matching the recipe —
   * ids are derived from the title and nothing else references them. Writes
   * the new file before removing the old one, so a failure can't lose the
   * recipe. Returns the recipe under its new id.
   */
  async rename(id: string, title: string): Promise<Recipe> {
    const recipe = await this.read(id)
    const clean = title.trim()
    if (!clean || clean === recipe.title) return recipe

    const desired = slugify(clean)
    if (desired === id) return this.update({ ...recipe, title: clean })

    const nextId = await this.uniqueId(desired)
    const moved: Recipe = { ...recipe, id: nextId, title: clean }
    await fs.writeFile(this.pathFor(nextId), toMarkdown(moved), 'utf8')
    await fs.rm(this.pathFor(id), { force: true })
    return moved
  }

  async setFavorite(id: string, favorite: boolean): Promise<Recipe> {
    return this.update({ ...(await this.read(id)), favorite })
  }

  /** Pass null (or blank) to unfile a recipe. */
  async setFolder(id: string, folder: string | null): Promise<Recipe> {
    const named = folder?.trim()
    return this.update({ ...(await this.read(id)), folder: named ? named : undefined })
  }

  /**
   * Folders exist only as values on recipes — there is nothing to create or
   * delete. A folder appears when a recipe names it and is gone once no recipe
   * does, which also means renaming one in a text editor just works.
   */
  async folders(): Promise<string[]> {
    const names = new Set<string>()
    for (const summary of await this.list()) {
      if (summary.folder) names.add(summary.folder)
    }
    return [...names].sort((a, b) => a.localeCompare(b))
  }

  async uniqueId(base: string): Promise<string> {
    let candidate = base
    let n = 2
    while (await exists(join(this.dir, `${candidate}.md`))) {
      candidate = `${base}-${n++}`
    }
    return candidate
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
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
