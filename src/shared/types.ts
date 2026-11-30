/**
 * Shared between main and renderer. Keep this free of Node/Electron imports.
 *
 * Entries in `ingredients` and `instructions` that start with "#" are group
 * headings ("# For the glaze"), not steps. Everything downstream — rendering,
 * markdown serialization — keys off that.
 */

/**
 * Which shell the shared React app is running in. The phone has no recipe
 * folder, importer or PDF export, so the UI hides those there.
 */
export type Platform = 'mac' | 'web'

export type ExtractionMethod = 'json-ld' | 'microdata' | 'claude' | 'manual'

/** How the sidebar orders recipes. Persisted in settings. */
export type SortMode = 'recent' | 'title' | 'time'

export const SORT_LABELS: Record<SortMode, string> = {
  recent: 'Recently added',
  title: 'Title A–Z',
  time: 'Quickest first'
}

export interface Recipe {
  id: string
  title: string
  /** Single optional folder name. Absent means unfiled. */
  folder?: string
  favorite: boolean
  description?: string
  ingredients: string[]
  instructions: string[]
  prepTime?: string
  cookTime?: string
  totalTime?: string
  yield?: string
  sourceUrl?: string
  sourceName?: string
  imageUrl?: string
  notes?: string
  tags: string[]
  savedAt: string
  extractedBy: ExtractionMethod
  /**
   * Stable across renames, unlike `id` (the filename). Identifies the recipe
   * to sync; assigned on first save.
   */
  syncId?: string
}

export interface RecipeSummary {
  id: string
  syncId?: string
  title: string
  folder?: string
  favorite: boolean
  sourceName?: string
  totalTime?: string
  tags: string[]
  savedAt: string
}

export type ThemeName = 'paper' | 'linen' | 'slate' | 'night' | 'midnight'
export type RecipeFont = 'serif' | 'sans'

export interface Appearance {
  theme: ThemeName
  /** Hex, e.g. "#9a4f2b". Everything tinted derives from this. */
  accent: string
  recipeFont: RecipeFont
  /** Multiplier on recipe prose sizes. 1 is the design default. */
  textScale: number
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: 'paper',
  accent: '#9a4f2b',
  recipeFont: 'serif',
  textScale: 1
}

export interface Settings {
  hasApiKey: boolean
  recipesDir: string
  model: string
  sort: SortMode
  appearance: Appearance
}

export interface SyncStatus {
  /** False until the Firebase project is filled into firebase-config.ts. */
  configured: boolean
  /** Set while signed in. */
  email?: string
  lastSync?: string
  /** Recipes added, edited or deleted here since the last sync, plus queued imports. */
  pending: number
}

/**
 * A recipe saved on the phone for the Mac to import. The phone can't fetch
 * other sites' pages (browsers forbid it), so it queues the link and the Mac
 * imports it on its next sync.
 */
export interface QueuedImport {
  id: string
  url?: string
  /** Pasted recipe text, read by Claude on the Mac. */
  text?: string
  /** Where pasted text came from, if known. */
  sourceUrl?: string
  addedAt: string
  /**
   * queued: still only on this phone, goes up at the next sync.
   * sent: in Firebase, waiting for the Mac.
   * failed: the Mac tried and couldn't; `error` says why.
   */
  state: 'queued' | 'sent' | 'failed'
  error?: string
}

/** What a sync did with queued imports, on whichever device ran it. */
export interface ImportSummary {
  /** Phone: links sent up for the Mac. */
  sent: number
  /** Mac: titles of recipes imported from the queue. */
  imported: string[]
  /** Mac: links it couldn't import, now marked with the reason. */
  failed: number
}

export type SyncOutcome =
  | {
      kind: 'done'
      status: SyncStatus
      sent: number
      received: number
      deletedHere: number
      deletedThere: number
      copies: string[]
      imports: ImportSummary
    }
  /** Stopped before deleting a suspicious number of recipes; rerun to confirm. */
  | { kind: 'confirm'; status: SyncStatus; here: number; there: number }

export interface ExportResult {
  path: string
  pages: number
}

export interface ImportResult {
  recipe: Recipe
  method: ExtractionMethod
  /** Set when a lower rung of the ladder was reached and it's worth saying why. */
  note?: string
}

export function isHeading(entry: string): boolean {
  return entry.trimStart().startsWith('#')
}

export function headingText(entry: string): string {
  return entry.trimStart().replace(/^#+\s*/, '')
}
