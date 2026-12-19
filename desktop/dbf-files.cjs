// DBF tables the user picked to edit in place. The page only ever holds an opaque token; this
// process maps it back to the path, and the API server asks it through the resolver given to startApp.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const TOKEN = /^dbf-[0-9a-f]{32}$/

/** Grants persisted in a small JSON file, so a table reopens after a restart. */
function createDbfGrants({ storePath }) {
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
        grant(file) {
            const known = Object.entries(grants).find(([, g]) => g.path === file)
            if (known) return known[0]
            const token = 'dbf-' + crypto.randomBytes(16).toString('hex')
            grants[token] = { path: file }
            save()
            return token
        },
        resolve(token) {
            if (typeof token !== 'string' || !TOKEN.test(token) || !Object.hasOwn(grants, token)) return null
            return { path: grants[token].path }
        },
    }
}

/** The open dialog answers { token, name } or null when cancelled; backups opens the backup folder. */
function installDbfFiles({ ipcMain, dialog, shell, grants, backupRoot, getWindow, trusted }) {
    const guard = (event) => {
        if (!trusted(event)) throw new Error('This page is not allowed to open files')
    }
    ipcMain.handle('dbf:open', async (event) => {
        guard(event)
        const result = await dialog.showOpenDialog(getWindow(), {
            properties: ['openFile'],
            filters: [{ name: 'DBF', extensions: ['dbf', 'DBF'] }, { name: 'All files', extensions: ['*'] }],
        })
        if (result.canceled || !result.filePaths[0]) return null
        const file = result.filePaths[0]
        return { token: grants.grant(file), name: path.basename(file) }
    })
    ipcMain.handle('dbf:backups', async (event) => {
        guard(event)
        fs.mkdirSync(backupRoot, { recursive: true })
        await shell.openPath(backupRoot)
    })
}

module.exports = { createDbfGrants, installDbfFiles }
