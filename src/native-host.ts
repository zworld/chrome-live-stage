import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const NATIVE_HOST_NAME = 'com.orca.chrome_live_stage'
const DEFAULT_EXTENSION_ID = 'opbmkefpbpbljkadlhpagkmfgfgfcjfe'

export interface NativeHostInstallResult {
  installed: boolean
  hostName: string
  launcherPath: string | null
  manifestPaths: string[]
  allowedOrigins: string[]
  error?: string
}

function normalizePathForCompare(p: string): string {
  return path.resolve(p).replace(/\/+$/, '').toLowerCase()
}

export function discoverChromeExtensionIds(options: {
  userDataDir?: string | null
  extensionPath?: string
}): string[] {
  const ids = new Set<string>()
  const userDataDir =
    options.userDataDir ??
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library/Application Support/Google/Chrome')
      : process.platform === 'linux'
        ? path.join(os.homedir(), '.config/google-chrome')
        : null)
  if (!userDataDir || !fs.existsSync(userDataDir)) return []

  const normalizedTarget = options.extensionPath ? normalizePathForCompare(options.extensionPath) : ''
  const profileDirs = new Set<string>(['Default'])
  try {
    const lsRaw = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8')) as {
      profile?: { info_cache?: Record<string, unknown> }
    }
    for (const dir of Object.keys(lsRaw.profile?.info_cache || {})) {
      profileDirs.add(dir)
    }
  } catch {
    // ignore
  }

  for (const dir of profileDirs) {
    for (const fileName of ['Secure Preferences', 'Preferences']) {
      const prefPath = path.join(userDataDir, dir, fileName)
      if (!fs.existsSync(prefPath)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8')) as {
          extensions?: { settings?: Record<string, Record<string, unknown>> }
        }
        const settings = parsed.extensions?.settings
        if (!settings || typeof settings !== 'object') continue
        for (const [extId, ev] of Object.entries(settings)) {
          if (!/^[a-p]{32}$/.test(extId) || !ev || typeof ev !== 'object') continue
          const extPath = typeof ev.path === 'string' ? ev.path : ''
          const manifest =
            ev.manifest && typeof ev.manifest === 'object' ? (ev.manifest as Record<string, unknown>) : null
          const manifestName = typeof manifest?.name === 'string' ? manifest.name : ''
          const pathMatches =
            Boolean(extPath) &&
            ((normalizedTarget && normalizePathForCompare(extPath) === normalizedTarget) ||
              extPath.includes('chrome-live-stage/chrome-extension') ||
              extPath.includes('chrome-live-stage\\chrome-extension'))
          if (pathMatches || manifestName.includes('Chrome Live Stage')) {
            ids.add(extId)
          }
        }
      } catch {
        // ignore unreadable prefs
      }
    }
  }

  return [...ids]
}

export function resolveNodeRuntimeForNativeHost(execPath = process.execPath): {
  command: string
  useElectronRunAsNode: boolean
} {
  const home = os.homedir()
  const isElectronLike = /orca|electron/i.test(path.basename(execPath)) || execPath.includes('.app/Contents/')
  if (execPath && !isElectronLike && fs.existsSync(execPath)) {
    return { command: execPath, useElectronRunAsNode: false }
  }

  const candidates = [
    path.join(home, '.local/bin/node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node'
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { command: c, useElectronRunAsNode: false }
    }
  }

  // Fallback to nvm installations if present
  const nvmVersions = path.join(home, '.nvm/versions/node')
  if (fs.existsSync(nvmVersions)) {
    try {
      const dirs = fs
        .readdirSync(nvmVersions)
        .filter((d) => d.startsWith('v'))
        .sort()
        .reverse()
      for (const d of dirs) {
        const bin = path.join(nvmVersions, d, 'bin/node')
        if (fs.existsSync(bin)) {
          return { command: bin, useElectronRunAsNode: false }
        }
      }
    } catch {
      // ignore
    }
  }

  if (execPath && fs.existsSync(execPath)) {
    return { command: execPath, useElectronRunAsNode: isElectronLike }
  }
  return { command: 'node', useElectronRunAsNode: false }
}

function getNativeMessagingHostDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    const candidates = [
      path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
      path.join(home, 'Library/Application Support/Google/Chrome Canary/NativeMessagingHosts'),
      path.join(home, 'Library/Application Support/Chromium/NativeMessagingHosts')
    ]
    return candidates.filter((dir, idx) => idx === 0 || fs.existsSync(path.dirname(dir)))
  }
  if (process.platform === 'linux') {
    const candidates = [
      path.join(home, '.config/google-chrome/NativeMessagingHosts'),
      path.join(home, '.config/chromium/NativeMessagingHosts')
    ]
    return candidates.filter((dir, idx) => idx === 0 || fs.existsSync(path.dirname(dir)))
  }
  return []
}

function readExistingAllowedOrigins(manifestPath: string): string[] {
  try {
    if (!fs.existsSync(manifestPath)) return []
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { allowed_origins?: unknown }
    if (!Array.isArray(parsed.allowed_origins)) return []
    return parsed.allowed_origins.filter(
      (x): x is string => typeof x === 'string' && /^chrome-extension:\/\/[a-p]{32}\/$/.test(x)
    )
  } catch {
    return []
  }
}

function shSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`
}

export function ensureNativeMessagingHostInstalled(options: {
  extensionPath: string
  hostScriptPath: string
  launcherDir?: string
  nativeHostDirs?: string[]
  userDataDir?: string | null
  execPath?: string
}): NativeHostInstallResult {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return {
      installed: false,
      hostName: NATIVE_HOST_NAME,
      launcherPath: null,
      manifestPaths: [],
      allowedOrigins: [],
      error: `Unsupported platform: ${process.platform}`
    }
  }
  if (!fs.existsSync(options.hostScriptPath)) {
    return {
      installed: false,
      hostName: NATIVE_HOST_NAME,
      launcherPath: null,
      manifestPaths: [],
      allowedOrigins: [],
      error: `Native host script not found: ${options.hostScriptPath}`
    }
  }

  try {
    const launcherDir = options.launcherDir || path.join(os.homedir(), '.orca-chrome-stage-native')
    fs.mkdirSync(launcherDir, { recursive: true })
    const launcherPath = path.join(launcherDir, 'chrome-live-stage-host.sh')
    const runtime = resolveNodeRuntimeForNativeHost(options.execPath)
    const envPrefix = runtime.useElectronRunAsNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
    const launcherBody = [
      '#!/bin/sh',
      '# Auto-generated by Orca Chrome Live Stage — Native Messaging Host launcher',
      `exec ${envPrefix}${shSingleQuote(runtime.command)} ${shSingleQuote(options.hostScriptPath)} "$@"`,
      ''
    ].join('\n')

    const existingLauncher = fs.existsSync(launcherPath) ? fs.readFileSync(launcherPath, 'utf8') : ''
    if (existingLauncher !== launcherBody) {
      fs.writeFileSync(launcherPath, launcherBody, { mode: 0o755 })
    }
    fs.chmodSync(launcherPath, 0o755)
    try {
      fs.chmodSync(options.hostScriptPath, 0o755)
    } catch {
      // ignore if read-only
    }

    const hostDirs = options.nativeHostDirs || getNativeMessagingHostDirs()
    const discoveredIds = discoverChromeExtensionIds({
      userDataDir: options.userDataDir,
      extensionPath: options.extensionPath
    })
    const originSet = new Set<string>(discoveredIds.map((id) => `chrome-extension://${id}/`))
    for (const dir of hostDirs) {
      for (const prev of readExistingAllowedOrigins(path.join(dir, `${NATIVE_HOST_NAME}.json`))) {
        originSet.add(prev)
      }
    }
    if (originSet.size === 0) {
      originSet.add(`chrome-extension://${DEFAULT_EXTENSION_ID}/`)
    }
    const allowedOrigins = [...originSet].sort()

    const manifestObj = {
      name: NATIVE_HOST_NAME,
      description: 'Orca Chrome Live Stage persistent native messaging bridge (lock-screen safe)',
      path: launcherPath,
      type: 'stdio',
      allowed_origins: allowedOrigins
    }
    const manifestJson = JSON.stringify(manifestObj, null, 2) + '\n'
    const writtenPaths: string[] = []

    for (const dir of hostDirs) {
      fs.mkdirSync(dir, { recursive: true })
      const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`)
      const prev = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : ''
      if (prev !== manifestJson) {
        fs.writeFileSync(manifestPath, manifestJson, 'utf8')
      }
      writtenPaths.push(manifestPath)
    }

    return {
      installed: writtenPaths.length > 0,
      hostName: NATIVE_HOST_NAME,
      launcherPath,
      manifestPaths: writtenPaths,
      allowedOrigins
    }
  } catch (err) {
    return {
      installed: false,
      hostName: NATIVE_HOST_NAME,
      launcherPath: null,
      manifestPaths: [],
      allowedOrigins: [],
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
