import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { getDefaultChromeExecutable } from './cdp-client'

const execFileAsync = promisify(execFile)

export interface ChromeProfileInfo {
  directory: string
  displayName: string
  name: string
  gaiaName: string
  gaiaGivenName: string
  email: string
  gaiaId: string
  shortcutName: string
  activeTime: number
  lastUsed: boolean
  lastActive: boolean
  extensionInstalled: boolean
  extensionEnabled: boolean
}

export interface LocalChromeProfilesSnapshot {
  userDataDir: string | null
  lastUsedDirectory: string | null
  lastActiveProfiles: string[]
  profiles: ChromeProfileInfo[]
}

export interface FrontmostChromeWindow {
  windowId: number
  windowTitle: string
  activeTabTitle: string
  activeTabUrl: string
}

const AUTO_PROFILE_TOKENS = new Set(['auto', 'current', 'active', 'focused', 'default-active', '当前', '自动'])

type JsonCacheEntry = { mtimeMs: number; size: number; data: unknown }
const jsonFileCache = new Map<string, JsonCacheEntry>()

function readJsonFileCachedSync<T>(filePath: string): T | null {
  try {
    const st = fs.statSync(filePath)
    const cached = jsonFileCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data as T
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
    jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed })
    return parsed
  } catch {
    return null
  }
}

async function readJsonFileCachedAsync<T>(filePath: string): Promise<T | null> {
  try {
    const st = await fs.promises.stat(filePath)
    const cached = jsonFileCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data as T
    }
    const raw = await fs.promises.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as T
    jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed })
    return parsed
  } catch {
    return null
  }
}

export function isAutoProfileQuery(query: string | null | undefined): boolean {
  if (!query) return false
  return AUTO_PROFILE_TOKENS.has(query.trim().toLowerCase())
}

export function getChromeUserDataDir(): string | null {
  const home = os.homedir()
  const candidates: string[] =
    process.platform === 'darwin'
      ? [
          path.join(home, 'Library/Application Support/Google/Chrome'),
          path.join(home, 'Library/Application Support/Google/Chrome Canary'),
          path.join(home, 'Library/Application Support/Chromium')
        ]
      : process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')]
        : [path.join(home, '.config/google-chrome'), path.join(home, '.config/chromium')]

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'Local State'))) return dir
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return null
}

function normalizePathForCompare(p: string): string {
  return path.resolve(p).replace(/\/+$/, '').toLowerCase()
}

function extractExtStatusFromParsed(
  parsed: { extensions?: { settings?: Record<string, Record<string, unknown>> } } | null,
  normalizedTarget: string
): { installed: boolean; enabled: boolean } | null {
  const settings = parsed?.extensions?.settings
  if (!settings || typeof settings !== 'object') return null
  for (const ev of Object.values(settings)) {
    if (!ev || typeof ev !== 'object') continue
    const extPath = typeof ev.path === 'string' ? ev.path : ''
    const manifest =
      ev.manifest && typeof ev.manifest === 'object' ? (ev.manifest as Record<string, unknown>) : null
    const manifestName = typeof manifest?.name === 'string' ? manifest.name : ''

    const pathMatches =
      Boolean(extPath) &&
      ((normalizedTarget && normalizePathForCompare(extPath) === normalizedTarget) ||
        extPath.includes('chrome-live-stage/chrome-extension') ||
        extPath.includes('chrome-live-stage\\chrome-extension'))
    const nameMatches = manifestName.includes('Chrome Live Stage')

    if (!pathMatches && !nameMatches) continue

    const stateVal = ev.state
    const disableReasons = Array.isArray(ev.disable_reasons) ? ev.disable_reasons : []
    const enabled = stateVal !== 0 && disableReasons.length === 0
    return { installed: true, enabled }
  }
  return null
}

function inspectProfileExtensionStatus(
  profileDirPath: string,
  extensionPath?: string
): { installed: boolean; enabled: boolean } {
  const normalizedTarget = extensionPath ? normalizePathForCompare(extensionPath) : ''
  const files = ['Secure Preferences', 'Preferences']
  for (const fileName of files) {
    const filePath = path.join(profileDirPath, fileName)
    const parsed = readJsonFileCachedSync<{ extensions?: { settings?: Record<string, Record<string, unknown>> } }>(
      filePath
    )
    const found = extractExtStatusFromParsed(parsed, normalizedTarget)
    if (found) return found
  }
  return { installed: false, enabled: false }
}

async function inspectProfileExtensionStatusAsync(
  profileDirPath: string,
  extensionPath?: string
): Promise<{ installed: boolean; enabled: boolean }> {
  const normalizedTarget = extensionPath ? normalizePathForCompare(extensionPath) : ''
  const files = ['Secure Preferences', 'Preferences']
  for (const fileName of files) {
    const filePath = path.join(profileDirPath, fileName)
    const parsed = await readJsonFileCachedAsync<{
      extensions?: { settings?: Record<string, Record<string, unknown>> }
    }>(filePath)
    const found = extractExtStatusFromParsed(parsed, normalizedTarget)
    if (found) return found
  }
  return { installed: false, enabled: false }
}

type LocalStateJson = {
  profile?: {
    last_used?: string
    last_active_profiles?: string[]
    info_cache?: Record<string, Record<string, unknown>>
  }
}

function buildProfilesFromLocalState(
  userDataDir: string,
  raw: LocalStateJson,
  extStatuses: Map<string, { installed: boolean; enabled: boolean }>
): LocalChromeProfilesSnapshot {
  const prof = raw.profile || {}
  const lastUsedDirectory = typeof prof.last_used === 'string' && prof.last_used ? prof.last_used : null
  const lastActiveProfiles = Array.isArray(prof.last_active_profiles)
    ? prof.last_active_profiles.filter((x): x is string => typeof x === 'string' && Boolean(x))
    : []
  const lastActiveSet = new Set(lastActiveProfiles)
  const infoCache = prof.info_cache && typeof prof.info_cache === 'object' ? prof.info_cache : {}

  const profiles: ChromeProfileInfo[] = []
  for (const [directory, entry] of Object.entries(infoCache)) {
    if (!entry || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    const gaiaName = typeof entry.gaia_name === 'string' ? entry.gaia_name.trim() : ''
    const gaiaGivenName = typeof entry.gaia_given_name === 'string' ? entry.gaia_given_name.trim() : ''
    const email = typeof entry.user_name === 'string' ? entry.user_name.trim() : ''
    const gaiaId = typeof entry.gaia_id === 'string' ? entry.gaia_id.trim() : ''
    const shortcutName = typeof entry.shortcut_name === 'string' ? entry.shortcut_name.trim() : ''
    const isUsingDefaultName = Boolean(entry.is_using_default_name)
    const activeTime = typeof entry.active_time === 'number' && Number.isFinite(entry.active_time) ? entry.active_time : 0
    const displayName =
      (isUsingDefaultName && gaiaGivenName) || name || gaiaGivenName || gaiaName || email || directory
    const extStatus = extStatuses.get(directory) || { installed: false, enabled: false }

    profiles.push({
      directory,
      displayName,
      name,
      gaiaName,
      gaiaGivenName,
      email,
      gaiaId,
      shortcutName,
      activeTime,
      lastUsed: directory === lastUsedDirectory,
      lastActive: lastActiveSet.has(directory),
      extensionInstalled: extStatus.installed,
      extensionEnabled: extStatus.enabled
    })
  }

  profiles.sort((a, b) => {
    if (a.lastUsed !== b.lastUsed) return a.lastUsed ? -1 : 1
    if (a.activeTime !== b.activeTime) return b.activeTime - a.activeTime
    return a.directory.localeCompare(b.directory)
  })

  return { userDataDir, lastUsedDirectory, lastActiveProfiles, profiles }
}

export function readLocalChromeProfiles(options?: {
  userDataDir?: string | null
  extensionPath?: string
}): LocalChromeProfilesSnapshot {
  const userDataDir = options?.userDataDir !== undefined ? options.userDataDir : getChromeUserDataDir()
  if (!userDataDir) {
    return { userDataDir: null, lastUsedDirectory: null, lastActiveProfiles: [], profiles: [] }
  }
  const localStatePath = path.join(userDataDir, 'Local State')
  const raw = readJsonFileCachedSync<LocalStateJson>(localStatePath)
  if (!raw) {
    return { userDataDir, lastUsedDirectory: null, lastActiveProfiles: [], profiles: [] }
  }
  const infoCache = raw.profile?.info_cache && typeof raw.profile.info_cache === 'object' ? raw.profile.info_cache : {}
  const extStatuses = new Map<string, { installed: boolean; enabled: boolean }>()
  for (const directory of Object.keys(infoCache)) {
    extStatuses.set(directory, inspectProfileExtensionStatus(path.join(userDataDir, directory), options?.extensionPath))
  }
  return buildProfilesFromLocalState(userDataDir, raw, extStatuses)
}

export async function readLocalChromeProfilesAsync(options?: {
  userDataDir?: string | null
  extensionPath?: string
}): Promise<LocalChromeProfilesSnapshot> {
  const userDataDir = options?.userDataDir !== undefined ? options.userDataDir : getChromeUserDataDir()
  if (!userDataDir) {
    return { userDataDir: null, lastUsedDirectory: null, lastActiveProfiles: [], profiles: [] }
  }
  const localStatePath = path.join(userDataDir, 'Local State')
  const raw = await readJsonFileCachedAsync<LocalStateJson>(localStatePath)
  if (!raw) {
    return { userDataDir, lastUsedDirectory: null, lastActiveProfiles: [], profiles: [] }
  }
  const infoCache = raw.profile?.info_cache && typeof raw.profile.info_cache === 'object' ? raw.profile.info_cache : {}
  const dirs = Object.keys(infoCache)
  const extStatuses = new Map<string, { installed: boolean; enabled: boolean }>()
  await Promise.all(
    dirs.map(async (directory) => {
      const st = await inspectProfileExtensionStatusAsync(path.join(userDataDir, directory), options?.extensionPath)
      extStatuses.set(directory, st)
    })
  )
  return buildProfilesFromLocalState(userDataDir, raw, extStatuses)
}

export function matchChromeProfile(query: string, profiles: ChromeProfileInfo[]): ChromeProfileInfo | null {
  const q = query.trim().toLowerCase()
  if (!q || profiles.length === 0) return null

  // Tier 1: exact match on canonical identifiers
  for (const p of profiles) {
    if (
      p.directory.toLowerCase() === q ||
      (p.email && p.email.toLowerCase() === q) ||
      (p.gaiaId && p.gaiaId.toLowerCase() === q)
    ) {
      return p
    }
  }

  // Tier 2: exact match on display names & aliases
  for (const p of profiles) {
    const names = [p.displayName, p.name, p.gaiaGivenName, p.gaiaName, p.shortcutName]
      .filter(Boolean)
      .map((s) => s.toLowerCase())
    if (names.includes(q)) return p
  }

  // Tier 3: exact match on email local part (before @)
  for (const p of profiles) {
    if (p.email) {
      const localPart = p.email.split('@')[0]?.toLowerCase()
      if (localPart && localPart === q) return p
    }
  }

  // Tier 4: unambiguous substring match
  const partialMatches = profiles.filter((p) => {
    const fields = [p.displayName, p.name, p.gaiaGivenName, p.gaiaName, p.email, p.directory, p.shortcutName]
      .filter(Boolean)
      .map((s) => s.toLowerCase())
    return fields.some((f) => f.includes(q))
  })
  if (partialMatches.length === 1) return partialMatches[0]

  return null
}

export function formatProfileLabel(profile: Pick<ChromeProfileInfo, 'displayName' | 'directory' | 'email'>): string {
  const parts = [profile.displayName || profile.directory]
  if (profile.directory && profile.directory !== profile.displayName) {
    parts.push(`(${profile.directory})`)
  }
  if (profile.email) {
    parts.push(`<${profile.email}>`)
  }
  return parts.join(' ')
}

let screenLockCache: { locked: boolean; at: number } | null = null
let screenLockInFlight: Promise<boolean> | null = null
const SCREEN_LOCK_CACHE_TTL_MS = 1500

export function parseMacScreenLockedFromIoreg(stdout: string): boolean {
  return /"IOConsoleLocked"\s*=\s*Yes/i.test(stdout) || /"CGSSessionScreenIsLocked"\s*=\s*Yes/i.test(stdout)
}

export async function detectMacScreenLocked(options?: { force?: boolean }): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  if (process.env.NODE_TEST_CONTEXT || process.env.ORCA_PLUGIN_TEST) return false
  const now = Date.now()
  if (!options?.force && screenLockCache && now - screenLockCache.at < SCREEN_LOCK_CACHE_TTL_MS) {
    return screenLockCache.locked
  }
  if (screenLockInFlight) return await screenLockInFlight

  screenLockInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync('ioreg', ['-n', 'Root', '-d1'], { timeout: 1000 })
      const locked = parseMacScreenLockedFromIoreg(stdout)
      screenLockCache = { locked, at: Date.now() }
      return locked
    } catch {
      screenLockCache = { locked: false, at: Date.now() }
      return false
    } finally {
      screenLockInFlight = null
    }
  })()

  return await screenLockInFlight
}

let frontWindowCache: { value: FrontmostChromeWindow | null; at: number } | null = null
let frontWindowInFlight: Promise<FrontmostChromeWindow | null> | null = null
const FRONT_WINDOW_CACHE_TTL_MS = 1000

export async function detectFrontmostChromeWindow(options?: {
  skip?: boolean
  force?: boolean
}): Promise<FrontmostChromeWindow | null> {
  if (options?.skip) return null
  if (process.platform !== 'darwin') return null
  if (process.env.NODE_TEST_CONTEXT || process.env.ORCA_PLUGIN_TEST) return null
  // Never call osascript / WindowServer while macOS screen is locked (remote headless operation).
  if (await detectMacScreenLocked()) return null

  const now = Date.now()
  if (!options?.force && frontWindowCache && now - frontWindowCache.at < FRONT_WINDOW_CACHE_TTL_MS) {
    return frontWindowCache.value
  }
  if (frontWindowInFlight) return await frontWindowInFlight

  const script = `
if application "Google Chrome" is running then
  tell application "Google Chrome"
    if (count of windows) > 0 then
      set w to front window
      set wid to id of w
      set wt to ""
      set tt to ""
      set tu to ""
      try
        set wt to title of w
      end try
      try
        set tt to title of active tab of w
        set tu to URL of active tab of w
      end try
      return (wid as string) & linefeed & wt & linefeed & tt & linefeed & tu
    end if
  end tell
end if
return ""
`
  frontWindowInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 1500 })
      const trimmed = stdout.replace(/\r/g, '').trimEnd()
      if (!trimmed) {
        frontWindowCache = { value: null, at: Date.now() }
        return null
      }
      const lines = trimmed.split('\n')
      const windowId = Number(lines[0]?.trim())
      if (!Number.isFinite(windowId)) {
        frontWindowCache = { value: null, at: Date.now() }
        return null
      }
      const res: FrontmostChromeWindow = {
        windowId,
        windowTitle: lines[1] || '',
        activeTabTitle: lines[2] || '',
        activeTabUrl: lines[3] || ''
      }
      frontWindowCache = { value: res, at: Date.now() }
      return res
    } catch {
      frontWindowCache = { value: null, at: Date.now() }
      return null
    } finally {
      frontWindowInFlight = null
    }
  })()

  return await frontWindowInFlight
}

export function openRealChromeProfile(options: {
  profileDirectory: string
  initialUrl?: string
  executable?: string
}): void {
  const exe = options.executable || getDefaultChromeExecutable()
  if (process.platform === 'darwin' && !fs.existsSync(exe)) {
    throw new Error(`未找到 Google Chrome 可执行文件：${exe}`)
  }
  const args = [`--profile-directory=${options.profileDirectory}`]
  if (options.initialUrl && options.initialUrl.trim()) {
    args.push(options.initialUrl.trim())
  }
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
  child.unref()
}
