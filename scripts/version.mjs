#!/usr/bin/env node
// One version for the whole project: the desktop app, web client, API server and Rust connector.
//
//   node scripts/version.mjs 0.2.1         set it everywhere (package.json, package-lock.json, Cargo)
//   node scripts/version.mjs --check       fail when the parts disagree (CI)
//   node scripts/version.mjs --check v0.2.1  ... or when they differ from a release tag
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = ['.', 'client', 'migration-gateway', 'desktop']
const CARGO_TOML = 'native/db-connector/Cargo.toml'
const CARGO_LOCK = 'native/db-connector/Cargo.lock'
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const write = (file, text) => fs.writeFileSync(path.join(root, file), text)
/** Keeps the file's own line endings and indentation. */
const writeJson = (file, value, original) => {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const indent = /^\{\r?\n(\s+)/.exec(original)?.[1] ?? '  '
  write(file, JSON.stringify(value, null, indent).replace(/\n/g, eol) + eol)
}
const cargoPackage = /(\[package\][^[]*?\nversion\s*=\s*")([^"]+)(")/
const cargoLockEntry = /(\[\[package\]\]\r?\nname = "db-connector"\r?\nversion = ")([^"]+)(")/

/** Every place a version is written, as [where, version]. */
function versions() {
  const found = []
  for (const dir of PACKAGES) {
    const pkg = path.join(dir, 'package.json')
    found.push([pkg, JSON.parse(read(pkg)).version])
    const lockFile = path.join(dir, 'package-lock.json')
    if (fs.existsSync(path.join(root, lockFile))) {
      const lock = JSON.parse(read(lockFile))
      found.push([lockFile, lock.version], [lockFile + ' (packages[""])', lock.packages?.['']?.version])
    }
  }
  found.push([CARGO_TOML, cargoPackage.exec(read(CARGO_TOML))?.[2]])
  found.push([CARGO_LOCK, cargoLockEntry.exec(read(CARGO_LOCK))?.[2]])
  return found
}

function set(version) {
  for (const dir of PACKAGES) {
    const pkgFile = path.join(dir, 'package.json')
    const pkgText = read(pkgFile)
    writeJson(pkgFile, { ...JSON.parse(pkgText), version }, pkgText)
    const lockFile = path.join(dir, 'package-lock.json')
    if (!fs.existsSync(path.join(root, lockFile))) continue
    const lockText = read(lockFile)
    const lock = JSON.parse(lockText)
    lock.version = version
    if (lock.packages?.['']) lock.packages[''].version = version
    writeJson(lockFile, lock, lockText)
  }
  for (const [file, pattern] of [[CARGO_TOML, cargoPackage], [CARGO_LOCK, cargoLockEntry]]) {
    const text = read(file)
    if (!pattern.test(text)) throw new Error('No version found in ' + file)
    write(file, text.replace(pattern, `$1${version}$3`))
  }
}

const [arg, tag] = process.argv.slice(2)
if (arg === '--check') {
  const found = versions()
  const expected = tag ? tag.replace(/^v/, '') : found[0][1]
  const wrong = found.filter(([, v]) => v !== expected)
  if (wrong.length) {
    console.error(`Versions do not match ${tag ? 'the tag ' + tag : expected}:`)
    for (const [where, v] of wrong) console.error(`  ${where}: ${v}`)
    console.error(`Run: node scripts/version.mjs ${expected}`)
    process.exit(1)
  }
  console.log('All parts are at version ' + expected)
} else if (arg && SEMVER.test(arg.replace(/^v/, ''))) {
  const version = arg.replace(/^v/, '')
  set(version)
  console.log('Version set to ' + version + ' in ' + versions().length + ' places')
} else {
  console.error('Usage: node scripts/version.mjs <x.y.z> | --check [vX.Y.Z]')
  process.exit(2)
}
