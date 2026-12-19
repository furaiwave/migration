// SQLite files the user picked in a system dialog. The page only ever holds an opaque token; this
// process maps it back to the path, and the API server asks it through the resolver given to startApp.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const TOKEN = /^sqlite-[0-9a-f]{32}$/
const EXTENSIONS = ['sqlite', 'sqlite3', 'db', 'db3', 's3db', 'sl3']

/** Grants persisted in a small JSON file, so saved connections keep working after a restart. */
function createSqliteGrants({ storePath }) {
    let grants = {}
    try {
        const saved = JSON.parse(fs.readFileSync(storePath, 'utf8'))
        if (saved && typeof saved === 'object') grants = saved
    } catch { /* no store yet, or a damaged one: start empty */ }
    const save = () => {
        fs.mkdirSync(path.dirname(storePath), { recursive: true })
        fs.writeFileSync(storePath, JSON.stringify(grants), { mode: 0o600 })
    }
    return {
        grant(file, create) {
            const known = Object.entries(grants).find(([, g]) => g.path === file)
            if (known && (!create || known[1].create)) return known[0]
            if (known) delete grants[known[0]]
            const token = 'sqlite-' + crypto.randomBytes(16).toString('hex')
            grants[token] = { path: file, create: !!create }
            save()
            return token
        },
        resolve(token) {
            if (typeof token !== 'string' || !TOKEN.test(token) || !Object.hasOwn(grants, token)) return null
            const { path: file, create } = grants[token]
            return { path: file, create: !!create }
        },
    }
}

/** The two dialogs the page may ask for; each answers { token, name } or null when cancelled. */
function installSqliteFiles({ ipcMain, dialog, grants, getWindow, trusted }) {
    const guard = (event) => {
        if (!trusted(event)) throw new Error('This page is not allowed to open files')
    }
    ipcMain.handle('sqlite:open', async (event) => {
        guard(event)
        const result = await dialog.showOpenDialog(getWindow(), {
            properties: ['openFile'],
            filters: [{ name: 'SQLite', extensions: EXTENSIONS }, { name: 'All files', extensions: ['*'] }],
        })
        if (result.canceled || !result.filePaths[0]) return null
        const file = result.filePaths[0]
        return { token: grants.grant(file, false), name: path.basename(file) }
    })
    ipcMain.handle('sqlite:create', async (event) => {
        guard(event)
        const result = await dialog.showSaveDialog(getWindow(), {
            defaultPath: 'database.sqlite',
            filters: [{ name: 'SQLite', extensions: EXTENSIONS }],
        })
        if (result.canceled || !result.filePath) return null
        return { token: grants.grant(result.filePath, true), name: path.basename(result.filePath) }
    })
}

module.exports = { createSqliteGrants, installSqliteFiles }
