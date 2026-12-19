// The installer packs only the files package.json's build.files names: a module that main.cjs
// requires but the list leaves out works from the folder and crashes the installed app at start.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const { build } = require(path.join(root, 'package.json'))

/** Local modules reachable from `file` through require('./…'), the file itself included. */
function reachable(file, seen = new Set()) {
  if (seen.has(file)) return seen
  seen.add(file)
  const source = fs.readFileSync(path.join(root, file), 'utf8')
  for (const [, request] of source.matchAll(/require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g)) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), request))
    // The bundled server under app/ and package.json are packed by their own entries.
    if (target.startsWith('app/') || !target.endsWith('.cjs')) continue
    reachable(target, seen)
  }
  return seen
}

test('every module the desktop app requires at start is packed into the installer', () => {
  const packed = new Set(build.files.filter((entry) => !entry.includes('*') && !entry.startsWith('!')))
  const missing = [...reachable('main.cjs'), 'preload.cjs'].filter((file) => !packed.has(file))
  assert.deepEqual(missing, [], 'add these to build.files in desktop/package.json')
})
