import { contextBridge, ipcRenderer } from 'electron'
import type {
  Appearance,
  ExportResult,
  ImportResult,
  Platform,
  QueuedImport,
  Recipe,
  RecipeSummary,
  Settings,
  SortMode,
  SyncOutcome,
  SyncStatus
} from '../shared/types'

/**
 * Every main-process handler returns {ok, value|error}. Unwrap it here so the
 * renderer just gets a promise that resolves or throws.
 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as
    | { ok: true; value: T }
    | { ok: false; error: string }

  if (!result.ok) throw new Error(result.error)
  return result.value
}

const api = {
  platform: 'mac' as Platform,
  settings: {
    get: (): Promise<Settings> => invoke('settings:get'),
    set: (patch: {
      apiKey?: string | null
      recipesDir?: string
      model?: string
      sort?: SortMode
      appearance?: Partial<Appearance>
    }): Promise<Settings> => invoke('settings:set', patch),
    pickDir: (): Promise<string | null> => invoke('settings:pickDir')
  },
  recipes: {
    list: (): Promise<RecipeSummary[]> => invoke('recipes:list'),
    folders: (): Promise<string[]> => invoke('recipes:folders'),
    rename: (id: string, title: string): Promise<Recipe> => invoke('recipes:rename', { id, title }),
    setFavorite: (id: string, favorite: boolean): Promise<Recipe> =>
      invoke('recipes:setFavorite', { id, favorite }),
    setFolder: (id: string, folder: string | null): Promise<Recipe> =>
      invoke('recipes:setFolder', { id, folder }),
    get: (id: string): Promise<Recipe> => invoke('recipes:get', id),
    save: (recipe: Recipe): Promise<Recipe> => invoke('recipes:save', recipe),
    remove: (id: string): Promise<void> => invoke('recipes:delete', id),
    reveal: (id: string): Promise<void> => invoke('recipes:reveal', id),
    exportPdf: (title: string): Promise<ExportResult | null> =>
      invoke('recipes:exportPdf', { title }),
    fitPrintZoom: (): Promise<number> => invoke('recipes:fitPrintZoom')
  },
  sync: {
    status: (): Promise<SyncStatus> => invoke('sync:status'),
    signIn: (email: string, password: string): Promise<SyncStatus> =>
      invoke('sync:signIn', { email, password }),
    signOut: (): Promise<SyncStatus> => invoke('sync:signOut'),
    run: (allowDeletions = false): Promise<SyncOutcome> => invoke('sync:run', { allowDeletions })
  },
  /**
   * The phone's queue of recipes for the Mac to import. The Mac imports
   * directly, so it has no queue of its own; it works through the phone's
   * when it syncs.
   */
  imports: {
    list: async (): Promise<QueuedImport[]> => [],
    add: async (_entry: { url?: string; text?: string; sourceUrl?: string }): Promise<QueuedImport> => {
      throw new Error('The Mac imports directly — use the box at the top.')
    },
    remove: async (_id: string): Promise<void> => undefined
  },
  importUrl: (url: string): Promise<ImportResult> => invoke('import:url', url),
  importText: (text: string, sourceUrl?: string): Promise<ImportResult> =>
    invoke('import:text', { text, sourceUrl }),
  openExternal: (url: string): Promise<void> => invoke('shell:open', url),
  openPath: (path: string): Promise<void> => invoke('shell:openPath', path),
  setWindowBackground: (colour: string): Promise<void> =>
    invoke('window:setBackground', colour)
}

export type RecipeBookApi = typeof api

contextBridge.exposeInMainWorld('api', api)
