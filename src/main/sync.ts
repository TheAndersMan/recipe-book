import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { app, shell } from 'electron'
import { isSyncConfigured } from '../shared/firebase-config'
import {
  FirestoreImports,
  FirestoreRecipes,
  refreshSession,
  signIn,
  SignedOutError,
  type Session
} from '../shared/firebase'
import {
  hashContent,
  NeedsConfirmationError,
  newSyncId,
  runSync,
  type LocalEntry,
  type LocalSide,
  type SyncBase
} from '../shared/sync'
import type { ImportSummary, SyncOutcome, SyncStatus } from '../shared/types'
import { extractFromText, extractFromUrl } from './recipe/extract'
import { markdownCodec, parseMarkdown, readSyncId, slugify, withSyncId } from '../shared/markdown'
import { RecipeStore } from './recipe/store'
import type { SettingsStore } from './settings'

const DEVICE = 'Mac'

/**
 * The recipe folder as sync sees it: one entry per markdown file, keyed by the
 * `sync_id` in its frontmatter rather than by filename, so a recipe renamed on
 * the phone moves its file here instead of arriving as a new recipe.
 */
class FolderSide implements LocalSide {
  /** syncId → recipe id (filename without .md), from the last list(). */
  private files = new Map<string, string>()

  constructor(private readonly store: RecipeStore) {}

  /**
   * Gives any file without a sync id one — recipes from before sync existed,
   * or written by hand — and re-ids a file that duplicates another's, which is
   * what copying a recipe in Finder produces.
   */
  async list(): Promise<LocalEntry[]> {
    this.files.clear()
    const entries: LocalEntry[] = []

    for (const { id, raw } of await this.store.listRaw()) {
      let syncId = readSyncId(raw)
      let content = raw
      if (!syncId || this.files.has(syncId)) {
        syncId = newSyncId()
        content = withSyncId(raw, syncId)
        await this.store.writeRaw(id, content)
      }
      this.files.set(syncId, id)
      entries.push({ syncId, content })
    }

    return entries
  }

  async write(syncId: string, content: string): Promise<void> {
    const slug = slugify(parseMarkdown(content, 'recipe').title)
    const current = this.files.get(syncId)

    // Keep the filename while it still matches the title, including the
    // "-2" a collision gave it; otherwise move to a name that does.
    const fits = current && (current === slug || new RegExp(`^${slug}-\\d+$`).test(current))
    const id = fits ? current : await this.store.uniqueId(slug)

    await this.store.writeRaw(id, content)
    if (current && current !== id) await fs.rm(this.store.pathFor(current), { force: true })
    this.files.set(syncId, id)
  }

  /** To the Trash, not erased — a delete that arrives by sync should be recoverable. */
  async remove(syncId: string): Promise<void> {
    const id = this.files.get(syncId)
    if (!id) return
    await shell.trashItem(this.store.pathFor(id)).catch(() => undefined)
    this.files.delete(syncId)
  }
}

interface StateFile {
  /** Keyed by account and folder: a different folder or account starts fresh. */
  [key: string]: { lastSync: string; base: SyncBase }
}

export class SyncService {
  private session: Session | null = null
  private running: Promise<SyncOutcome> | null = null
  private readonly stateFile = join(app.getPath('userData'), 'sync-state.json')

  constructor(
    private readonly settings: SettingsStore,
    private readonly store: RecipeStore
  ) {}

  private stateKey(uid: string): string {
    return `${uid}|${this.store.getDir()}`
  }

  private async readState(): Promise<StateFile> {
    try {
      return JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as StateFile
    } catch {
      return {}
    }
  }

  /** A run that failed partway keeps its progress but not a new "last synced" time. */
  private async writeState(uid: string, base: SyncBase, finished: boolean): Promise<void> {
    const state = await this.readState()
    const key = this.stateKey(uid)
    const lastSync = finished ? new Date().toISOString() : state[key]?.lastSync
    state[key] = { lastSync: lastSync ?? '', base }
    await fs.writeFile(this.stateFile, JSON.stringify(state, null, 2), 'utf8')
  }

  async status(): Promise<SyncStatus> {
    const account = this.settings.syncAccount
    if (!isSyncConfigured() || !account) {
      return { configured: isSyncConfigured(), pending: 0 }
    }
    const saved = (await this.readState())[this.stateKey(account.uid)]
    return {
      configured: true,
      email: account.email,
      lastSync: saved?.lastSync || undefined,
      pending: await this.pending(saved?.base ?? {})
    }
  }

  /** Read-only count of what the next sync would send. Never writes files. */
  private async pending(base: SyncBase): Promise<number> {
    const seen = new Set<string>()
    let count = 0
    for (const { raw } of await this.store.listRaw()) {
      const syncId = readSyncId(raw)
      if (!syncId || seen.has(syncId)) {
        count++
        continue
      }
      seen.add(syncId)
      if (base[syncId] !== (await hashContent(raw))) count++
    }
    for (const syncId of Object.keys(base)) if (!seen.has(syncId)) count++
    return count
  }

  async signIn(email: string, password: string): Promise<SyncStatus> {
    if (!isSyncConfigured()) throw new Error('Sync isn’t set up yet — see firebase-config.ts.')
    const session = await signIn(email, password)
    this.session = session
    await this.settings.setSyncAccount({
      email: session.email,
      uid: session.uid,
      refreshToken: session.refreshToken
    })
    return this.status()
  }

  async signOut(): Promise<SyncStatus> {
    this.session = null
    await this.settings.setSyncAccount(null)
    return this.status()
  }

  /** A current ID token, refreshing it when it's within a minute of expiring. */
  private async token(): Promise<string> {
    if (this.session && this.session.expiresAt - 60_000 > Date.now()) return this.session.idToken

    const account = this.settings.syncAccount
    if (!account) throw new SignedOutError('Sign in to sync in Settings.')
    try {
      this.session = await refreshSession(account.refreshToken, account.email)
    } catch (error) {
      if (error instanceof SignedOutError) await this.signOut()
      throw error
    }
    if (this.session.refreshToken !== account.refreshToken) {
      await this.settings.setSyncAccount({ ...account, refreshToken: this.session.refreshToken })
    }
    return this.session.idToken
  }

  /**
   * Imports what the phone queued, with the same importer as the URL box.
   * Each one is deleted from the queue once its recipe is saved here, or
   * marked with the reason it failed so the phone can say why. Failed ones
   * stay put until the phone dismisses them; they aren't retried.
   */
  private async importQueued(uid: string): Promise<ImportSummary> {
    const queue = new FirestoreImports(uid, () => this.token(), DEVICE)
    const summary: ImportSummary = { sent: 0, imported: [], failed: 0 }
    const options = { apiKey: this.settings.apiKey, model: this.settings.model }

    for (const item of await queue.list()) {
      if (item.error) continue
      let extraction
      try {
        if (item.url) extraction = await extractFromUrl(item.url, options)
        else if (item.text) {
          extraction = await extractFromText(item.text, { ...options, sourceUrl: item.sourceUrl })
        } else throw new Error('Nothing to import: no link or text.')
      } catch (error) {
        await queue.fail(item.id, error instanceof Error ? error.message : String(error))
        summary.failed++
        continue
      }
      const recipe = await this.store.create(extraction.recipe)
      await queue.remove(item.id)
      summary.imported.push(recipe.title)
    }
    return summary
  }

  /** One sync at a time; a second press while one runs gets the same result. */
  run(allowDeletions = false): Promise<SyncOutcome> {
    this.running ??= this.runOnce(allowDeletions).finally(() => {
      this.running = null
    })
    return this.running
  }

  private async runOnce(allowDeletions: boolean): Promise<SyncOutcome> {
    const account = this.settings.syncAccount
    if (!isSyncConfigured() || !account) throw new Error('Sign in to sync in Settings.')

    // Imports first, so the recipes they make go back to the phone in this
    // same sync rather than the next one.
    const imports = await this.importQueued(account.uid)

    const saved = (await this.readState())[this.stateKey(account.uid)]
    try {
      const summary = await runSync({
        local: new FolderSide(this.store),
        remote: new FirestoreRecipes(account.uid, () => this.token(), DEVICE),
        codec: markdownCodec,
        base: saved?.base ?? {},
        saveBase: (base, finished) => this.writeState(account.uid, base, finished),
        allowDeletions
      })
      return { kind: 'done', status: await this.status(), ...summary, imports }
    } catch (error) {
      if (error instanceof NeedsConfirmationError) {
        return { kind: 'confirm', status: await this.status(), ...error.deletions }
      }
      throw error
    }
  }
}
