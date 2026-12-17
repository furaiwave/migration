// The open session, for this page only: a reload starts clean (nothing is kept in the browser),
// and the server wipes the session's files when the page goes away.
let current: string | null = null

export function rememberSession(id: string | null): void {
    current = id
}

export function lastSession(): string | null {
    return current
}
