import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import { DEFAULT_APPEARANCE, SORT_LABELS, type Appearance, type SortMode } from '../shared/types'

/**
 * The API key and the sync refresh token are encrypted with Electron's
 * safeStorage, which on macOS is backed by the login Keychain — neither sits on
 * disk in plaintext, and the renderer is never told what they are (only whether
 * one exists).
 */

interface StoredSettings {
  apiKeyEncrypted?: string
  apiKeyPlain?: string
  recipesDir?: string
  model?: string
  sort?: SortMode
  appearance?: Partial<Appearance>
  sync?: StoredSyncAccount
}

/** The Firebase sign-in. Only the refresh token is secret; the password is never kept. */
interface StoredSyncAccount {
  email: string
  uid: string
  refreshTokenEncrypted?: string
  refreshTokenPlain?: string
}

export interface SyncAccount {
  email: string
  uid: string
  refreshToken: string
}

const DEFAULT_MODEL = 'claude-opus-5'
const DEFAULT_DIR = join(homedir(), 'Development', 'recipe-book', 'recipes')

export class SettingsStore {
  private cache: StoredSettings = {}
  private file: string

  constructor() {
    this.file = join(app.getPath('userData'), 'settings.json')
  }

  async load(): Promise<void> {
    try {
      this.cache = JSON.parse(await fs.readFile(this.file, 'utf8')) as StoredSettings
    } catch {
      this.cache = {}
    }
  }

  private async persist(): Promise<void> {
    await fs.mkdir(app.getPath('userData'), { recursive: true })
    await fs.writeFile(this.file, JSON.stringify(this.cache, null, 2), 'utf8')
  }

  get recipesDir(): string {
    return this.cache.recipesDir ?? DEFAULT_DIR
  }

  get model(): string {
    return this.cache.model ?? DEFAULT_MODEL
  }

  get apiKey(): string | undefined {
    return reveal(this.cache.apiKeyEncrypted, this.cache.apiKeyPlain)
  }

  async setApiKey(key: string | null): Promise<void> {
    delete this.cache.apiKeyEncrypted
    delete this.cache.apiKeyPlain

    const trimmed = key?.trim()
    if (trimmed) {
      const sealed = seal(trimmed)
      this.cache.apiKeyEncrypted = sealed.encrypted
      this.cache.apiKeyPlain = sealed.plain
    }
    await this.persist()
  }

  get syncAccount(): SyncAccount | undefined {
    const stored = this.cache.sync
    if (!stored) return undefined
    const refreshToken = reveal(stored.refreshTokenEncrypted, stored.refreshTokenPlain)
    return refreshToken ? { email: stored.email, uid: stored.uid, refreshToken } : undefined
  }

  async setSyncAccount(account: SyncAccount | null): Promise<void> {
    if (account) {
      const sealed = seal(account.refreshToken)
      this.cache.sync = {
        email: account.email,
        uid: account.uid,
        refreshTokenEncrypted: sealed.encrypted,
        refreshTokenPlain: sealed.plain
      }
    } else {
      delete this.cache.sync
    }
    await this.persist()
  }

  async setRecipesDir(dir: string): Promise<void> {
    this.cache.recipesDir = dir
    await this.persist()
  }

  async setModel(model: string): Promise<void> {
    this.cache.model = model.trim() || DEFAULT_MODEL
    await this.persist()
  }

  get sort(): SortMode {
    const stored = this.cache.sort
    return stored && stored in SORT_LABELS ? stored : 'recent'
  }

  async setSort(sort: SortMode): Promise<void> {
    if (!(sort in SORT_LABELS)) return
    this.cache.sort = sort
    await this.persist()
  }

  /** Merged over the defaults, so a partial or older file still loads. */
  get appearance(): Appearance {
    return { ...DEFAULT_APPEARANCE, ...(this.cache.appearance ?? {}) }
  }

  async setAppearance(patch: Partial<Appearance>): Promise<void> {
    this.cache.appearance = { ...this.appearance, ...patch }
    await this.persist()
  }
}

function seal(secret: string): { encrypted?: string; plain?: string } {
  if (safeStorage.isEncryptionAvailable()) {
    return { encrypted: safeStorage.encryptString(secret).toString('base64') }
  }
  return { plain: secret }
}

function reveal(encrypted: string | undefined, plain: string | undefined): string | undefined {
  if (encrypted && safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
    } catch {
      return undefined
    }
  }
  return plain
}
