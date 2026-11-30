import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type {
  ImportResult,
  QueuedImport,
  Recipe,
  RecipeSummary,
  Settings,
  SyncOutcome,
  SyncStatus
} from '../../shared/types'
import ImportBar from './components/ImportBar'
import RecipeView from './components/RecipeView'
import SettingsPanel from './components/SettingsPanel'
import Sidebar from './components/Sidebar'
import { useSwipeBack } from './swipeBack'
import { applyAppearance } from './theme'

export interface Notice {
  tone: 'note' | 'error'
  text: string
  /** Optional button on the right of the banner, e.g. "Open in Preview". */
  action?: { label: string; path: string }
}

/** The phone build: no importer, no files, and the list and recipe take turns on screen. */
const WEB = window.api.platform === 'web'

export default function App(): JSX.Element {
  const [summaries, setSummaries] = useState<RecipeSummary[]>([])
  const [folders, setFolders] = useState<string[]>([])
  const [selected, setSelected] = useState<Recipe | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [banner, setBanner] = useState<Notice | null>(null)
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null)
  /** The phone's recipes waiting for the Mac to import them. Always empty on the Mac. */
  const [queued, setQueued] = useState<QueuedImport[]>([])
  const [syncing, setSyncing] = useState(false)
  /** True while an inline editor is open — sync waits, so it can't overwrite a draft. */
  const [editing, setEditing] = useState(false)

  // Also re-reads the sync status, so the unsynced count follows every save.
  const refresh = useCallback(async () => {
    const [list, names, status, waiting] = await Promise.all([
      window.api.recipes.list(),
      window.api.recipes.folders(),
      window.api.sync.status(),
      window.api.imports.list()
    ])
    setSummaries(list)
    setFolders(names)
    setSyncStatus(status)
    setQueued(waiting)
    return list
  }, [])

  /** Both filing actions write the file, then re-read what's on disk. */
  const applyFiling = useCallback(
    async (id: string, change: () => Promise<Recipe>) => {
      const updated = await change()
      setSelected((current) => (current?.id === id ? updated : current))
      await refresh()
    },
    [refresh]
  )

  useEffect(() => {
    void (async () => {
      const loaded = await window.api.settings.get()
      applyAppearance(loaded.appearance)
      setSettings(loaded)
      const list = await refresh()
      // No key and nothing saved yet — send them to settings on first run.
      if (!loaded.hasApiKey) setShowSettings(true)
      // A fresh phone has nothing until it signs in and syncs.
      if (WEB && !list.length && !(await window.api.sync.status()).email) setShowSettings(true)
    })()
  }, [refresh])

  const selectedRef = useRef<Recipe | null>(null)
  selectedRef.current = selected

  /**
   * On the phone the list and the recipe share one scrolling page, so the
   * list's position is saved on the way in and put back on the way out.
   */
  const listScroll = useRef(0)

  const select = useCallback(async (id: string) => {
    setBanner(null)
    const recipe = await window.api.recipes.get(id)
    if (!selectedRef.current) {
      listScroll.current = window.scrollY
      // Where the list sat on screen, so a swipe back can show it there.
      const top = document.querySelector('.sidebar')?.getBoundingClientRect().top ?? 0
      document.documentElement.style.setProperty('--list-top', `${top}px`)
    }
    setSelected(recipe)
    window.scrollTo(0, 0)
  }, [])

  /** Set by back(); the list's scroll is put back once it has rendered again. */
  const restoreList = useRef(false)

  const back = useCallback(() => {
    restoreList.current = true
    setSelected(null)
    setBanner(null)
  }, [])

  // A layout effect: after the list is back in the page, before it's painted,
  // so it never shows at the top for a frame first.
  useLayoutEffect(() => {
    if (selected || !restoreList.current) return
    restoreList.current = false
    window.scrollTo(0, listScroll.current)
  }, [selected])

  // Off while editing, so a stray swipe can't throw away an unsaved edit.
  useSwipeBack(WEB && selected !== null && !editing && !showSettings, back)

  const onImported = useCallback(
    async (result: ImportResult) => {
      await refresh()
      setSelected(result.recipe)
      setBanner(result.note ? { tone: 'note', text: result.note } : null)
    },
    [refresh]
  )

  const onDelete = useCallback(
    async (id: string) => {
      await window.api.recipes.remove(id)
      setSelected((current) => (current?.id === id ? null : current))
      await refresh()
    },
    [refresh]
  )

  const sync = useCallback(
    async (allowDeletions = false): Promise<void> => {
      setSyncing(true)
      try {
        const outcome = await window.api.sync.run(allowDeletions)
        if (outcome.kind === 'confirm') {
          setSyncStatus(outcome.status)
          if (window.confirm(deletionWarning(outcome.here, outcome.there, WEB))) {
            await sync(true)
          }
          return
        }

        // A synced rename moves the file, so find the open recipe again by its
        // sync id; if it was deleted elsewhere, close it.
        const list = await refresh()
        const current = selectedRef.current
        if (current) {
          const match = list.find(
            (summary) =>
              (current.syncId && summary.syncId === current.syncId) || summary.id === current.id
          )
          setSelected(match ? await window.api.recipes.get(match.id) : null)
        }
        setBanner({ tone: 'note', text: describeSync(outcome, WEB) })
      } catch (error) {
        setBanner({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
        await refresh()
      } finally {
        setSyncing(false)
      }
    },
    [refresh]
  )

  const onSave = useCallback(
    async (recipe: Recipe) => {
      const saved = await window.api.recipes.save(recipe)
      setSelected(saved)
      await refresh()
    },
    [refresh]
  )

  return (
    <div className={`app${WEB ? ' app--web' : ''}${selected ? ' app--reading' : ''}`}>
      {/* Content fills the frameless window, so the top strip has to opt into
          being a drag handle or there's nothing to grab the window by. */}
      {!WEB && <div className="titlebar no-print" />}

      <Sidebar
        summaries={summaries}
        selectedId={selected?.id ?? null}
        sort={settings?.sort ?? 'recent'}
        onSelect={select}
        onSort={async (sort) => setSettings(await window.api.settings.set({ sort }))}
        onToggleFavorite={(id, favorite) =>
          void applyFiling(id, () => window.api.recipes.setFavorite(id, favorite))
        }
        onOpenSettings={() => setShowSettings(true)}
        sync={syncStatus}
        syncing={syncing}
        syncBlocked={editing}
        onSync={() => {
          if (syncStatus?.email) void sync()
          else setShowSettings(true)
        }}
        queued={queued}
        onRemoveQueued={async (id) => {
          await window.api.imports.remove(id)
          await refresh()
        }}
      >
        {/* The phone queues imports for the Mac, from the top of the list. */}
        {WEB && (
          <ImportBar
            hasApiKey
            onImported={onImported}
            onError={(text) => setBanner({ tone: 'error', text })}
            onQueued={() => {
              setBanner({
                tone: 'note',
                text: 'Saved for your Mac. It becomes a recipe once you’ve synced here, then on the Mac, then here again.'
              })
              void refresh()
            }}
          />
        )}
      </Sidebar>

      <main className="main">
        <div className="no-print">
          {/* Only shown where the list and recipe take turns — see phone.css. */}
          {selected && (
            <button className="back-button" onClick={back}>
              <span aria-hidden="true">‹</span> Recipes
            </button>
          )}
          {!WEB && (
            <ImportBar
              hasApiKey={settings?.hasApiKey ?? false}
              onImported={onImported}
              onError={(text) => setBanner({ tone: 'error', text })}
            />
          )}
          {banner && (
            <div className={`banner banner--${banner.tone}`}>
              <span className="banner__text">{banner.text}</span>
              {banner.action && (
                <button
                  className="banner__action"
                  onClick={() => void window.api.openPath(banner.action!.path)}
                >
                  {banner.action.label}
                </button>
              )}
              <button className="banner__close" onClick={() => setBanner(null)} aria-label="Dismiss">
                ×
              </button>
            </div>
          )}
        </div>

        {selected ? (
          <RecipeView
            recipe={selected}
            folders={folders}
            onDelete={onDelete}
            onSave={onSave}
            onNotice={(notice) => setBanner(notice)}
            onEditingChange={setEditing}
            onToggleFavorite={(id, favorite) =>
              void applyFiling(id, () => window.api.recipes.setFavorite(id, favorite))
            }
            onSetFolder={(id, folder) =>
              void applyFiling(id, () => window.api.recipes.setFolder(id, folder))
            }
            onRename={async (id, title) => {
              // Renaming moves the file, so the recipe comes back under a new
              // id — take whatever the store returns rather than matching ids.
              const renamed = await window.api.recipes.rename(id, title)
              setSelected(renamed)
              await refresh()
            }}
          />
        ) : (
          <EmptyState count={summaries.length} />
        )}
      </main>

      {showSettings && settings && (
        <SettingsPanel
          settings={settings}
          sync={syncStatus}
          onSyncStatus={setSyncStatus}
          onClose={() => setShowSettings(false)}
          onChange={async (patch) => {
            const next = await window.api.settings.set(patch)
            applyAppearance(next.appearance)
            setSettings(next)
            await refresh()
          }}
        />
      )}
    </div>
  )
}

function deletionWarning(here: number, there: number, web: boolean): string {
  const recipes = (n: number): string => `${n} recipe${n === 1 ? '' : 's'}`
  const parts = [
    here
      ? web
        ? `delete ${recipes(here)} from this phone`
        : `move ${recipes(here)} on this Mac to the Trash`
      : '',
    there ? `delete ${there} recipe${there === 1 ? '' : 's'} from your other devices` : ''
  ].filter(Boolean)
  return `This sync would ${parts.join(' and ')}. That's more than usual — sync anyway?`
}

function describeSync(outcome: Extract<SyncOutcome, { kind: 'done' }>, web: boolean): string {
  const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
  const { imports } = outcome
  const parts = [
    imports.imported.length
      ? `imported ${plural(imports.imported.length, 'recipe')} from your phone`
      : '',
    imports.sent ? `sent ${plural(imports.sent, 'link')} for your Mac to import` : '',
    outcome.sent ? `sent ${plural(outcome.sent, 'change')}` : '',
    outcome.received ? `received ${plural(outcome.received, 'change')}` : '',
    outcome.deletedHere
      ? web
        ? `deleted ${plural(outcome.deletedHere, 'recipe')} here`
        : `moved ${plural(outcome.deletedHere, 'deleted recipe')} to the Trash`
      : '',
    outcome.deletedThere ? `removed ${plural(outcome.deletedThere, 'recipe')} from other devices` : ''
  ].filter(Boolean)

  let text = parts.length
    ? `Synced: ${parts.join(', ')}.`
    : 'Already in sync — nothing changed on either side.'
  if (imports.failed) {
    text += ` ${plural(imports.failed, 'link')} from your phone couldn’t be imported; the phone shows why after its next sync.`
  }
  for (const copy of outcome.copies) {
    text += ` A recipe was edited on both devices, so the other version was kept as “${copy}”.`
  }
  return text
}

function EmptyState({ count }: { count: number }): JSX.Element {
  return (
    <div className="empty">
      <h1>Recipe Book</h1>
      <p>
        {WEB
          ? count === 0
            ? 'Nothing on this phone yet. Sign in under Settings, then sync to bring your recipes over.'
            : 'Pick a recipe from the list.'
          : count === 0
          ? 'Paste a recipe URL above. The recipe gets pulled out and saved as a clean page — no ads, no life story.'
          : 'Pick a recipe from the list, or paste a new URL above.'}
      </p>
    </div>
  )
}
