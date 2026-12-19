// Electron main process: starts the API + client server in this process and shows it in a window.
const path = require('node:path')
const fs = require('node:fs')
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, session } = require('electron')
const { installUpdater, canSelfUpdate } = require('./updater.cjs')
const { createSqliteGrants, installSqliteFiles } = require('./sqlite-files.cjs')
const { createDbfGrants, installDbfFiles } = require('./dbf-files.cjs')

const { productName } = require('./package.json')
// Preserve the existing desktop profile when changing the public product name.
const profilePath = path.join(app.getPath('appData'), 'dbf inspector')
fs.mkdirSync(profilePath, { recursive: true })
app.setPath('userData', profilePath)

const PREFERRED_PORT = 47300

// Chromium keeps its own copies on disk (HTTP cache, IndexedDB, Cache Storage). The app writes no
// data there and API responses are sent with no-store, but whatever an earlier version or a stray
// response left is removed at start and on exit. localStorage holds only display preferences.
async function clearBrowserTraces() {
    const browser = session.defaultSession
    await Promise.allSettled([
        browser.clearCache(),
        browser.clearStorageData({ storages: ['indexdb', 'cachestorage', 'serviceworkers', 'shadercache', 'filesystem', 'websql'] }),
    ])
}

// One window for the whole app; a second launch brings it to front instead.
if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    let win = null
    let host = null

    app.on('second-instance', () => {
        if (!win) return
        if (win.isMinimized()) win.restore()
        win.focus()
    })

    async function start() {
        await clearBrowserTraces()
        // Temporary copies of uploaded tables while the app runs; the server wipes them (overwrite,
        // then delete) when a session ends, on exit, and on the next start after a crash.
        process.env.DBF_SESSION_DIR ??= path.join(app.getPath('userData'), 'sessions')
        process.env.DBF_CONNECTOR_BIN = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, 'app'), 'native', process.platform === 'win32' ? 'db-connector.exe' : 'db-connector')
        const { startApp } = require('./app/server.cjs')
        const sqliteGrants = createSqliteGrants({ storePath: path.join(app.getPath('userData'), 'sqlite-files.json') })
        const dbfGrants = createDbfGrants({ storePath: path.join(app.getPath('userData'), 'dbf-files.json') })
        const dbfBackupRoot = path.join(app.getPath('userData'), 'dbf-backups')
        host = await startApp({ clientDir: path.join(__dirname, 'app', 'client'), preferredPort: PREFERRED_PORT, sqliteFiles: sqliteGrants, dbfFiles: dbfGrants, dbfBackupRoot })

        Menu.setApplicationMenu(null)
        win = new BrowserWindow({
            width: 1440,
            height: 920,
            minWidth: 900,
            minHeight: 600,
            title: productName,
            icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
            show: false,
            autoHideMenuBar: true,
            webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') },
        })
        win.once('ready-to-show', () => win.show())
        win.on('closed', () => { win = null })

        const isAppUrl = (url) => url === host.url || url.startsWith(host.url + '/')
        // Links to other sites open in the browser; the window only ever shows the app.
        win.webContents.setWindowOpenHandler(({ url }) => {
            if (/^https?:/.test(url)) void shell.openExternal(url)
            return { action: 'deny' }
        })
        win.webContents.on('will-navigate', (event, url) => {
            if (isAppUrl(url)) return
            event.preventDefault()
            if (/^https?:/.test(url)) void shell.openExternal(url)
        })
        // Without a menu: F5 / Ctrl+R reload, F12 / Ctrl+Shift+I developer tools, Ctrl +/-/0 zoom.
        win.webContents.on('before-input-event', (event, input) => {
            if (input.type !== 'keyDown') return
            const ctrl = input.control || input.meta
            const key = input.key.toLowerCase()
            const wc = win.webContents
            if (input.key === 'F5' || (ctrl && key === 'r')) wc.reload()
            else if (input.key === 'F12' || (ctrl && input.shift && key === 'i')) wc.toggleDevTools()
            else if (ctrl && (key === '=' || key === '+')) wc.setZoomLevel(wc.getZoomLevel() + 0.5)
            else if (ctrl && key === '-') wc.setZoomLevel(wc.getZoomLevel() - 0.5)
            else if (ctrl && key === '0') wc.setZoomLevel(0)
            else return
            event.preventDefault()
        })

        // Update checks read the GitHub release feed; downloads start only from the app's button.
        const selfUpdate = canSelfUpdate({ isPackaged: app.isPackaged, platform: process.platform, env: process.env })
        installUpdater({
            app,
            ipcMain,
            updater: selfUpdate ? require('electron-updater').autoUpdater : null,
            getWindow: () => win,
            trusted: (event) => isAppUrl(event.senderFrame?.url ?? ''),
        })

        // SQLite files: the page gets tokens from these dialogs, the server resolves them to paths.
        installSqliteFiles({ ipcMain, dialog, grants: sqliteGrants, getWindow: () => win, trusted: (event) => isAppUrl(event.senderFrame?.url ?? '') })
        // DBF tables edited in place: same token scheme; backups stay in the app's own folder.
        installDbfFiles({ ipcMain, dialog, shell, grants: dbfGrants, backupRoot: dbfBackupRoot, getWindow: () => win, trusted: (event) => isAppUrl(event.senderFrame?.url ?? '') })

        await win.loadURL(host.url)
    }

    app.whenReady()
        .then(start)
        .catch((err) => {
            dialog.showErrorBox("Could not start Data Migrator", err instanceof Error ? err.stack ?? err.message : String(err))
            app.exit(1)
        })

    app.on('window-all-closed', () => app.quit())
    // Closing the server wipes the temporary folder; then the browser's own traces go too.
    require('./graceful-quit.cjs').installGracefulQuit(app, async () => {
        try { await host?.close() } finally { await clearBrowserTraces() }
    })
}
