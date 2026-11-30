import type { RecipeBookApi } from '../preload'
import {
  FirestoreImports,
  FirestoreRecipes,
  refreshSession,
  signIn,
  SignedOutError,
  type Session
} from '../shared/firebase'
import { isSyncConfigured } from '../shared/firebase-config'
import { markdownCodec, parseMarkdown, toMarkdown } from '../shared/markdown'
import {
  hashContent,
  NeedsConfirmationError,
  newSyncId,
  runSync,
  type LocalEntry,
  type LocalSide,
  type SyncBase
} from '../shared/sync'
import {
  DEFAULT_APPEARANCE,
  type Appearance,
  type ImportSummary,
  type QueuedImport,
  type Recipe,
  type RecipeSummary,
  type Settings,
  type SortMode,
  type SyncOutcome,
  type SyncStatus
} from '../shared/types'
import {
  allRecipes,
  deleteRecipe,
  readMeta,
  readRecipe,
  writeMeta,
  writeRecipe
} from './db'

/**
 * `window.api` for the phone. The same surface the Mac's preload exposes, so
 * the React app runs unchanged. Recipes live in IndexedDB, keyed by sync id,
 * and that sync id doubles as the recipe id here: there are no filenames to
 * keep in step with titles, so a rename is just an edit.
 */

const DEVICE = 'iPhone'

interface StoredSettings {
  sort: SortMode
  appearance: Appearance
}

interface Account {
  email: string
  uid: string
  refreshToken: string
}

interface SyncState {
  uid: string
  lastSync?: string
  base: SyncBase
}

const UNAVAILABLE = 'That’s only available in the Mac app.'

/**
 * The import queue as this phone keeps it. `dismissed` marks one removed
 * here whose Firebase copy still needs deleting at the next sync.
 */
type LocalImport = QueuedImport & { dismissed?: boolean }

async function loadQueue(): Promise<LocalImport[]> {
  return (await readMeta<LocalImport[]>('imports')) ?? []
}

function saveQueue(queue: LocalImport[]): Promise<void> {
  return writeMeta('imports', queue)
}

/** Only the parts a person sees; dismissed ones are gone as far as they know. */
function visible(queue: LocalImport[]): QueuedImport[] {
  return queue.filter((item) => !item.dismissed).map(({ dismissed: _, ...item }) => item)
}

async function addToQueue(entry: {
  url?: string
  text?: string
  sourceUrl?: string
}): Promise<QueuedImport> {
  const url = entry.url?.trim()
  const text = entry.text?.trim()
  if (!url && !text) throw new Error('Paste a link or some recipe text first.')
  if (url && !/^https?:\/\/\S+$/i.test(/^https?:/i.test(url) ? url : `https://${url}`)) {
    throw new Error('That doesn’t look like a link.')
  }
  const item: QueuedImport = {
    id: newSyncId(),
    ...(url ? { url: /^https?:/i.test(url) ? url : `https://${url}` } : {}),
    ...(text ? { text } : {}),
    ...(entry.sourceUrl?.trim() ? { sourceUrl: entry.sourceUrl.trim() } : {}),
    addedAt: new Date().toISOString(),
    state: 'queued'
  }
  await saveQueue([item, ...(await loadQueue())])
  return item
}

/** Removing one that never left the phone just drops it. */
async function removeFromQueue(id: string): Promise<void> {
  const queue = await loadQueue()
  await saveQueue(
    queue.flatMap((item) => {
      if (item.id !== id) return [item]
      return item.state === 'queued' ? [] : [{ ...item, dismissed: true }]
    })
  )
}

async function loadSettings(): Promise<StoredSettings> {
  const saved = await readMeta<Partial<StoredSettings>>('settings')
  return {
    sort: saved?.sort ?? 'recent',
    appearance: { ...DEFAULT_APPEARANCE, ...saved?.appearance }
  }
}

function snapshot(stored: StoredSettings): Settings {
  return {
    // Nothing on the phone uses a key; reporting none would open Settings on
    // every launch, which is the Mac's first-run nudge.
    hasApiKey: true,
    recipesDir: '',
    model: '',
    sort: stored.sort,
    appearance: stored.appearance
  }
}

async function read(id: string): Promise<Recipe> {
  const raw = await readRecipe(id)
  if (raw === undefined) throw new Error('That recipe isn’t on this phone any more.')
  return parseMarkdown(raw, id)
}

async function save(recipe: Recipe): Promise<Recipe> {
  const full: Recipe = { ...recipe, syncId: recipe.id }
  await writeRecipe(recipe.id, toMarkdown(full))
  return full
}

function summarize(recipe: Recipe): RecipeSummary {
  return {
    id: recipe.id,
    syncId: recipe.syncId,
    title: recipe.title,
    folder: recipe.folder,
    favorite: recipe.favorite,
    sourceName: recipe.sourceName,
    totalTime: recipe.totalTime,
    tags: recipe.tags,
    savedAt: recipe.savedAt
  }
}

async function list(): Promise<RecipeSummary[]> {
  const summaries: RecipeSummary[] = []
  for (const { syncId, raw } of await allRecipes()) {
    try {
      summaries.push(summarize(parseMarkdown(raw, syncId)))
    } catch {
      // A recipe whose frontmatter won't parse shouldn't hide the rest.
    }
  }
  return summaries.sort((a, b) => b.savedAt.localeCompare(a.savedAt))
}

/** IndexedDB as sync's local side. Writes and deletes are immediate and final. */
const local: LocalSide = {
  async list(): Promise<LocalEntry[]> {
    return (await allRecipes()).map(({ syncId, raw }) => ({ syncId, content: raw }))
  },
  write: (syncId, content) => writeRecipe(syncId, content),
  remove: (syncId) => deleteRecipe(syncId)
}

class Sync {
  private session: Session | null = null
  private running: Promise<SyncOutcome> | null = null

  private async state(uid: string): Promise<SyncState | undefined> {
    const saved = await readMeta<SyncState>('syncState')
    // Signing in as someone else starts from scratch rather than diffing
    // this phone against another account's history.
    return saved?.uid === uid ? saved : undefined
  }

  async status(): Promise<SyncStatus> {
    const account = await readMeta<Account>('account')
    if (!isSyncConfigured() || !account) return { configured: isSyncConfigured(), pending: 0 }
    const saved = await this.state(account.uid)
    return {
      configured: true,
      email: account.email,
      lastSync: saved?.lastSync,
      pending: await this.pending(saved?.base ?? {})
    }
  }

  private async pending(base: SyncBase): Promise<number> {
    let count = (await loadQueue()).filter((item) => item.state === 'queued' || item.dismissed).length
    const here = await allRecipes()
    for (const { syncId, raw } of here) {
      if (base[syncId] !== (await hashContent(raw))) count++
    }
    const ids = new Set(here.map((recipe) => recipe.syncId))
    for (const syncId of Object.keys(base)) if (!ids.has(syncId)) count++
    return count
  }

  async signIn(email: string, password: string): Promise<SyncStatus> {
    const session = await signIn(email, password)
    this.session = session
    await writeMeta('account', {
      email: session.email,
      uid: session.uid,
      refreshToken: session.refreshToken
    } satisfies Account)
    return this.status()
  }

  async signOut(): Promise<SyncStatus> {
    this.session = null
    await writeMeta('account', undefined)
    return this.status()
  }

  private async token(): Promise<string> {
    if (this.session && this.session.expiresAt - 60_000 > Date.now()) return this.session.idToken

    const account = await readMeta<Account>('account')
    if (!account) throw new SignedOutError('Sign in to sync in Settings.')
    try {
      this.session = await refreshSession(account.refreshToken, account.email)
    } catch (error) {
      if (error instanceof SignedOutError) await this.signOut()
      throw error
    }
    if (this.session.refreshToken !== account.refreshToken) {
      await writeMeta('account', { ...account, refreshToken: this.session.refreshToken })
    }
    return this.session.idToken
  }

  /**
   * Sends queued links up, deletes dismissed ones, then reads the queue back
   * to learn what happened: one that's gone was imported by the Mac, and one
   * with an error couldn't be. The queue is saved after every step, so a sync
   * that fails partway never sends the same link twice.
   */
  private async exchangeImports(uid: string): Promise<ImportSummary> {
    const remote = new FirestoreImports(uid, () => this.token(), DEVICE)
    let queue = await loadQueue()
    let sent = 0

    for (const item of queue) {
      if (item.dismissed) {
        await remote.remove(item.id)
        queue = queue.filter((other) => other.id !== item.id)
      } else if (item.state === 'queued') {
        await remote.add(item)
        queue = queue.map((other) => (other.id === item.id ? { ...other, state: 'sent' } : other))
        sent++
      } else continue
      await saveQueue(queue)
    }

    const there = new Map((await remote.list()).map((item) => [item.id, item]))
    const next: LocalImport[] = []
    for (const item of queue) {
      const match = there.get(item.id)
      if (!match) continue
      there.delete(item.id)
      next.push(
        match.error ? { ...item, state: 'failed', error: match.error } : { ...item, state: 'sent' }
      )
    }
    // Queued from somewhere else, such as another phone.
    for (const item of there.values()) {
      next.push({
        id: item.id,
        url: item.url,
        text: item.text,
        sourceUrl: item.sourceUrl,
        addedAt: item.addedAt,
        state: item.error ? 'failed' : 'sent',
        error: item.error
      })
    }
    await saveQueue(next.sort((a, b) => b.addedAt.localeCompare(a.addedAt)))
    return { sent, imported: [], failed: 0 }
  }

  run(allowDeletions: boolean): Promise<SyncOutcome> {
    this.running ??= this.runOnce(allowDeletions).finally(() => {
      this.running = null
    })
    return this.running
  }

  private async runOnce(allowDeletions: boolean): Promise<SyncOutcome> {
    const account = await readMeta<Account>('account')
    if (!isSyncConfigured() || !account) throw new Error('Sign in to sync in Settings.')

    const imports = await this.exchangeImports(account.uid)

    const saved = await this.state(account.uid)
    try {
      const summary = await runSync({
        local,
        remote: new FirestoreRecipes(account.uid, () => this.token(), DEVICE),
        codec: markdownCodec,
        base: saved?.base ?? {},
        saveBase: async (base, finished) => {
          const lastSync = finished ? new Date().toISOString() : saved?.lastSync
          await writeMeta('syncState', { uid: account.uid, lastSync, base } satisfies SyncState)
        },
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

export function createWebApi(): RecipeBookApi {
  const sync = new Sync()

  return {
    platform: 'web',
    settings: {
      get: async () => snapshot(await loadSettings()),
      set: async (patch) => {
        const current = await loadSettings()
        const next: StoredSettings = {
          sort: patch.sort ?? current.sort,
          appearance: { ...current.appearance, ...patch.appearance }
        }
        await writeMeta('settings', next)
        return snapshot(next)
      },
      pickDir: async () => null
    },
    recipes: {
      list,
      folders: async () => {
        const names = new Set<string>()
        for (const summary of await list()) if (summary.folder) names.add(summary.folder)
        return [...names].sort((a, b) => a.localeCompare(b))
      },
      rename: async (id, title) => {
        const recipe = await read(id)
        const clean = title.trim()
        return clean && clean !== recipe.title ? save({ ...recipe, title: clean }) : recipe
      },
      setFavorite: async (id, favorite) => save({ ...(await read(id)), favorite }),
      setFolder: async (id, folder) => {
        const named = folder?.trim()
        return save({ ...(await read(id)), folder: named ? named : undefined })
      },
      get: read,
      save,
      remove: deleteRecipe,
      reveal: async () => {
        throw new Error(UNAVAILABLE)
      },
      exportPdf: async () => {
        throw new Error(UNAVAILABLE)
      },
      fitPrintZoom: async () => 1
    },
    sync: {
      status: () => sync.status(),
      signIn: (email, password) => sync.signIn(email, password),
      signOut: () => sync.signOut(),
      run: (allowDeletions = false) => sync.run(allowDeletions)
    },
    imports: {
      list: async () => visible(await loadQueue()),
      add: addToQueue,
      remove: removeFromQueue
    },
    importUrl: async () => {
      throw new Error(UNAVAILABLE)
    },
    importText: async () => {
      throw new Error(UNAVAILABLE)
    },
    openExternal: async (url) => {
      if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener')
    },
    openPath: async () => {
      throw new Error(UNAVAILABLE)
    },
    // Tints the iOS status bar area to match the theme.
    setWindowBackground: async (colour) => {
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colour)
    }
  }
}
