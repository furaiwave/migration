// DBF tables and folders the user picked to work with in place. The page only ever holds an opaque
// token; this process maps it back to the path, and the API server asks it through the resolver
// given to startApp. Folders are kept like connections: they stay listed until the user forgets them.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const TOKEN = /^dbf-[0-9a-f]{32}$/
const FOLDER_TOKEN = /^dbfdir-[0-9a-f]{32}$/

/** A folder's display name; a drive root has no base name, so it shows as itself (D:\). */
const folderName = (folder) => path.basename(folder) || folder

/**
 * Grants persisted in a small JSON file, so tables and folders reopen after a restart. Tables are
 * stored as { "dbf-…": { path } } (the format of earlier versions), folders as
 * { "dbfdir-…": { path, folder: true } } in the same map, in the order they were added.
 */
function createDbfGrants({ storePath }) {
    let grants = {}
    try {
        const saved = JSON.parse(fs.readFileSync(storePath, 'utf8'))
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) grants = saved
    } catch { /* no store yet, or a damaged one: start empty */ }
    const save = () => {
        fs.mkdirSync(path.dirname(storePath), { recursive: true })
        fs.writeFileSync(storePath, JSON.stringify(grants), { mode: 0o600 })
    }
    const find = (pattern, value) => {
        if (typeof value !== 'string' || !pattern.test(value) || !Object.hasOwn(grants, value)) return null
        const grant = grants[value]
        return grant && typeof grant.path === 'string' ? grant : null
    }
    const add = (prefix, pattern, target, extra) => {
        const known = Object.entries(grants).find(([token, g]) => pattern.test(token) && g.path === target)
        if (known) return known[0]
        const token = prefix + crypto.randomBytes(16).toString('hex')
        grants[token] = { path: target, ...extra }
        save()
        return token
    }
    return {
        grant: (file) => add('dbf-', TOKEN, file, {}),
        resolve(token) {
            const grant = find(TOKEN, token)
            return grant ? { path: grant.path } : null
        },
        grantFolder: (folder) => add('dbfdir-', FOLDER_TOKEN, folder, { folder: true }),
        resolveFolder(token) {
            const grant = find(FOLDER_TOKEN, token)
            return grant ? { path: grant.path } : null
        },
        folders: () =>
            Object.entries(grants)
                .filter(([token]) => find(FOLDER_TOKEN, token))
                .map(([token, g]) => ({ token, name: folderName(g.path) })),
        forgetFolder(token) {
            if (!find(FOLDER_TOKEN, token)) return false
            delete grants[token]
            save()
            return true
        },
    }
}

/**
 * dbf:open answers { token, name } for one table or null when cancelled; dbf:backups opens the
 * backup folder. dbf:addFolder, dbf:folders, dbf:showFolder and dbf:forgetFolder keep the list of
 * folders the editor shows as connections.
 */
function installDbfFiles({ ipcMain, dialog, shell, grants, backupRoot, getWindow, trusted }) {
    const handle = (channel, fn) =>
        ipcMain.handle(channel, async (event, ...args) => {
            if (!trusted(event)) throw new Error('This page is not allowed to open files')
            return fn(...args)
        })
    handle('dbf:open', async () => {
        const result = await dialog.showOpenDialog(getWindow(), {
            properties: ['openFile'],
            filters: [{ name: 'DBF', extensions: ['dbf', 'DBF'] }, { name: 'All files', extensions: ['*'] }],
        })
        if (result.canceled || !result.filePaths[0]) return null
        const file = result.filePaths[0]
        return { token: grants.grant(file), name: path.basename(file) }
    })
    handle('dbf:backups', async () => {
        fs.mkdirSync(backupRoot, { recursive: true })
        await shell.openPath(backupRoot)
    })
    handle('dbf:addFolder', async () => {
        const result = await dialog.showOpenDialog(getWindow(), {
            title: 'Folder with DBF tables',
            // The dialog's "New folder" button lets people make the folder their tables will go to.
            properties: ['openDirectory', 'createDirectory'],
        })
        if (result.canceled || !result.filePaths[0]) return null
        const folder = result.filePaths[0]
        return { token: grants.grantFolder(folder), name: folderName(folder) }
    })
    handle('dbf:folders', async () => grants.folders())
    handle('dbf:showFolder', async (token) => {
        const folder = grants.resolveFolder(token)
        if (!folder) throw new Error('Unknown folder')
        // openPath answers an error message (a moved or deleted folder) instead of throwing.
        const failed = await shell.openPath(folder.path)
        if (failed) throw new Error(failed)
    })
    handle('dbf:forgetFolder', async (token) => grants.forgetFolder(token))
}

module.exports = { createDbfGrants, installDbfFiles }
