// The only bridge between the page and Electron: update status and actions, SQLite and DBF file dialogs, DBF folders.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dataMigratorDesktop', {
    updates: {
        get: () => ipcRenderer.invoke('updates:get'),
        check: () => ipcRenderer.invoke('updates:check'),
        download: () => ipcRenderer.invoke('updates:download'),
        install: () => ipcRenderer.invoke('updates:install'),
        onChange(listener) {
            const handler = (_event, state) => listener(state)
            ipcRenderer.on('updates:state', handler)
            return () => ipcRenderer.removeListener('updates:state', handler)
        },
    },
    files: {
        openSqlite: () => ipcRenderer.invoke('sqlite:open'),
        createSqlite: () => ipcRenderer.invoke('sqlite:create'),
        openDbf: () => ipcRenderer.invoke('dbf:open'),
        showDbfBackups: () => ipcRenderer.invoke('dbf:backups'),
        addDbfFolder: () => ipcRenderer.invoke('dbf:addFolder'),
        listDbfFolders: () => ipcRenderer.invoke('dbf:folders'),
        showDbfFolder: (token) => ipcRenderer.invoke('dbf:showFolder', token),
        forgetDbfFolder: (token) => ipcRenderer.invoke('dbf:forgetFolder', token),
    },
})
