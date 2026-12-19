// Updates from GitHub Releases. Nothing is downloaded until the user asks: a check only reads the
// release feed, the download starts from the app's "Download" button, and the new version is
// installed when the user restarts from the app or quits it.

const CHANNEL = 'updates:state'
const RECHECK_MS = 6 * 60 * 60 * 1000
const FIRST_CHECK_MS = 8000

/** Short, single-line error text: the updater's messages can carry whole HTTP responses. */
function shortError(error) {
    const text = error instanceof Error ? error.message : String(error)
    return text.split('\n')[0].slice(0, 300)
}

/**
 * Wires electron-updater to the window through IPC.
 * @param {object} options
 * @param {{ getVersion(): string }} options.app
 * @param {{ handle(channel: string, listener: Function): void }} options.ipcMain
 * @param {import('electron-updater').AppUpdater | null} options.updater null when this build cannot update itself
 * @param {() => import('electron').BrowserWindow | null} options.getWindow
 * @param {(event: any) => boolean} options.trusted only the app's own page may drive updates
 * @param {{ setTimeout: typeof setTimeout, setInterval: typeof setInterval }} [options.timers]
 */
function installUpdater({ app, ipcMain, updater, getWindow, trusted, timers = globalThis }) {
    let state = { status: updater ? 'idle' : 'unsupported', current: app.getVersion() }
    const set = (patch) => {
        const next = { status: patch.status, current: state.current, ...patch }
        state = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined))
        const win = getWindow()
        if (win && !win.isDestroyed()) win.webContents.send(CHANNEL, state)
    }
    const busy = () => state.status === 'checking' || state.status === 'downloading'

    if (updater) {
        updater.autoDownload = false
        updater.autoInstallOnAppQuit = true
        updater.allowPrerelease = false
        updater.logger = null
        updater.on('checking-for-update', () => set({ status: 'checking' }))
        updater.on('update-available', (info) => set({ status: 'available', version: info.version }))
        updater.on('update-not-available', () => set({ status: 'latest', checkedAt: Date.now() }))
        updater.on('download-progress', (progress) =>
            set({ status: 'downloading', version: state.version, percent: Math.round(progress.percent ?? 0) }))
        updater.on('update-downloaded', (info) => set({ status: 'ready', version: info.version }))
        updater.on('error', (error) => set({ status: 'error', version: state.version, error: shortError(error) }))
    }

    const check = async () => {
        // A found or downloaded update stays offered; checking again would only hide it.
        if (!updater || busy() || state.status === 'ready' || state.status === 'available') return state
        try {
            await updater.checkForUpdates()
        } catch (error) {
            set({ status: 'error', error: shortError(error) })
        }
        return state
    }
    const guard = (run) => (event) => (trusted(event) ? run() : state)

    ipcMain.handle('updates:get', guard(() => state))
    ipcMain.handle('updates:check', guard(check))
    ipcMain.handle('updates:download', guard(async () => {
        if (!updater || state.status !== 'available') return state
        set({ status: 'downloading', version: state.version, percent: 0 })
        try {
            await updater.downloadUpdate()
        } catch (error) {
            set({ status: 'error', version: state.version, error: shortError(error) })
        }
        return state
    }))
    ipcMain.handle('updates:install', guard(() => {
        if (!updater || state.status !== 'ready') return state
        // Silent install with the options chosen at first setup, then start the new version.
        // The app quits through its normal path, so the server wipes its temporary files.
        timers.setTimeout(() => updater.quitAndInstall(true, true), 0)
        return state
    }))

    if (updater) {
        timers.setTimeout(() => void check(), FIRST_CHECK_MS)
        const repeat = timers.setInterval(() => void check(), RECHECK_MS)
        repeat?.unref?.()
    }
    return { getState: () => state, check }
}

/** Only an installed NSIS build can replace itself; the portable exe and development runs cannot. */
function canSelfUpdate({ isPackaged, platform, env }) {
    return isPackaged && platform === 'win32' && !env.PORTABLE_EXECUTABLE_DIR
}

module.exports = { installUpdater, canSelfUpdate, shortError }
