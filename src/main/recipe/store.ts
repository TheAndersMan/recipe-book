import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { newSyncId } from '../../shared/sync'
import { parseMarkdown, readSyncId, slugify, toMarkdown } from '../../shared/markdown'
import type { Recipe, RecipeSummary } from '../../shared/types'

/**
 * Recipes live as markdown files with YAML frontmatter — greppable, printable,
 * editable in any editor, and they outlive this app. The file on disk is the
 * source of truth; there is no database. The format itself is in
 * shared/markdown.ts.
 */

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
