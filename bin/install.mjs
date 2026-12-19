// Shared by the source and packaged Mac installers. No service access in offline mode.
import { randomBytes, scryptSync } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readProfile, validateProfile } from '../lib/profile.mjs'

const [, , action, root, work, menu] = process.argv
const { ECHO_DISPLAY_LANGUAGE: language, HOME, ECHO_PASSWORD: password } = process.env
const file = (name) => path.join(root, name)
const status = (name) => lstatSync(name, { throwIfNoEntry: false })
const service = 'com.echo.chat'
const domain = 'gui/' + process.getuid()
// Keep Homebrew's stable symlink in launchd instead of a versioned Cellar path.
const node = process.env.ECHO_INSTALL_NODE || process.execPath

async function check() {
  for (const name of ['data', 'data/logs', 'data/echo.env', 'data/auth.json', 'data/state.json', 'config.json']) {
    if (status(file(name))?.isSymbolicLink()) throw new Error(name)
  }
  await validateProfile(root)
  return readProfile(file('data/auth.json'), {})
}

function agents() {
  const directory = path.join(HOME, 'Library/LaunchAgents')
  mkdirSync(directory, { recursive: true })
  const plist = (label) => path.join(directory, label + '.plist')
  const previous = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', plist(service)], { encoding: 'utf8' })
  const old = previous.status === 0 ? JSON.parse(previous.stdout).EnvironmentVariables ?? {} : {}
  const saved = old.ECHO_ROOT && old.ECHO_ROOT !== root ? {} : old
  const bind = process.env.ECHO_BIND === undefined ? saved.ECHO_BIND : process.env.ECHO_BIND === 'all' ? 'all' : 'local'
  const port = process.env.ECHO_PORT || saved.ECHO_PORT || '8787'
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw new Error('ECHO_PORT')
  const common = { ECHO_ROOT: root, ECHO_PORT: String(port), ECHO_LANGUAGE: language }
  const result = []
  function add(label, binary, stem, env, extra) {
    const spec = {
      Label: label, ProgramArguments: binary, RunAtLoad: true, KeepAlive: true,
      StandardOutPath: file('data/logs/' + stem + '.out.log'),
      StandardErrorPath: file('data/logs/' + stem + '.err.log'),
      EnvironmentVariables: { ...common, ...env }, ...extra,
    }
    const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], { input: JSON.stringify(spec) })
    result.push({ label, plist: plist(label), xml })
  }
  add(service, [node, file('server.mjs')], 'echo', {
    PATH: path.dirname(node) + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    ...(['all', 'local'].includes(bind) ? { ECHO_BIND: bind } : {}),
  }, { WorkingDirectory: root, ThrottleInterval: 5 })
  if (menu) add('com.echo.menubar', [menu], 'menubar', { ECHO_SERVICE: service }, { LimitLoadToSessionType: 'Aqua', ProcessType: 'Interactive' })
  return { directory, result, port }
}

async function install() {
  const auth = await check()
  const next = path.join(work, 'next')
  const backup = path.join(work, 'previous')
  const pending = (name) => path.join(next, name)
  const { directory, result: jobs, port } = action === 'offline' ? { result: [], port: '0' } : agents()
  const changed = []
  const stopped = []
  const started = []
  const launch = (...args) => execFileSync('launchctl', args, { stdio: 'ignore' })
  const stop = (job) => launch('bootout', domain + '/' + job.label)
  const start = (job) => launch('bootstrap', domain, job.plist)
  function replace(from, to, old, remove = false) {
    if (status(to)) renameSync(to, old)
    changed.push(() => {
      if (status(to)) renameSync(to, from)
      if (status(old)) renameSync(old, to)
    })
    if (!remove) renameSync(from, to)
  }

  // Existing credentials, login settings and sessions survive an upgrade.
  if (password && !auth.password) {
    if (password.length < 6) throw new Error('ECHO_PASSWORD')
    const config = await readProfile(file('config.json'), { language })
    const salt = randomBytes(16).toString('hex')
    auth.password = { salt, hash: scryptSync(password, salt, 64).toString('hex') }
    auth.setAt = new Date().toISOString()
    config.requirePassword = true
    writeFileSync(pending('data/auth.json'), JSON.stringify(auth, null, 2), { mode: 0o600 })
    writeFileSync(pending('config.json'), JSON.stringify(config, null, 2), { mode: 0o600 })
  }
  mkdirSync(file('data/logs'), { recursive: true, mode: 0o700 })
  chmodSync(file('data'), 0o700)
  for (const name of ['data/echo.env', 'data/auth.json']) if (existsSync(file(name))) chmodSync(file(name), 0o600)
  mkdirSync(backup)
  // A custom target can be on another volume. Keep each rename on its own filesystem.
  const agentWork = directory && mkdtempSync(path.join(directory, '.echo-install-'))
  try {
    for (const job of jobs) {
      writeFileSync(path.join(agentWork, job.label), job.xml, { mode: 0o600 })
      if (spawnSync('launchctl', ['print', domain + '/' + job.label], { stdio: 'ignore' }).status === 0) {
        stop(job)
        stopped.push(job)
      }
    }
    for (const name of ['server.mjs', 'install.sh', 'package.json', 'package-lock.json', 'node_modules', 'bin', 'lib', 'public', 'tests', 'docs', 'CHANGELOG.md', 'README.md', 'README.zh-CN.md', 'Echo.app', 'config.json']) {
      if (existsSync(pending(name))) replace(pending(name), file(name), path.join(backup, name))
    }
    if (existsSync(pending('build/EchoBar'))) {
      if (status(file('build'))?.isSymbolicLink()) throw new Error('build')
      mkdirSync(file('build'), { recursive: true })
      for (const binary of ['EchoBar', 'EchoNoteModel']) {
        // A failed optional helper build must not keep running an obsolete model.
        const name = 'build/' + binary
        replace(pending(name), file(name), path.join(backup, binary), !existsSync(pending(name)))
      }
    }
    for (const name of ['auth.json', 'echo.env']) {
      if (existsSync(pending('data/' + name))) replace(pending('data/' + name), file('data/' + name), path.join(backup, name))
    }
    for (const job of jobs) {
      replace(path.join(agentWork, job.label), job.plist, path.join(agentWork, job.label + '.previous'))
      start(job)
      started.push(job)
    }
  } catch (error) {
    let restored = true
    for (const undo of [...started.reverse().map(job => () => stop(job)), ...changed.reverse(), ...stopped.map(job => () => start(job))]) {
      try { undo() } catch { restored = false }
    }
    if (!restored) {
      console.error([backup, agentWork].filter(Boolean).join('\n'))
      throw error // Keep the recovery copies. The shell cleanup checks for "previous".
    }
    if (agentWork) rmSync(agentWork, { recursive: true })
    rmSync(backup, { recursive: true })
    throw error
  }
  if (agentWork) rmSync(agentWork, { recursive: true })
  rmSync(backup, { recursive: true })
  process.stdout.write(String(port))
}

try {
  if (action === 'check') process.stdout.write((await check()).password ? 'existing' : 'new')
  else if (action === 'install' || action === 'offline') await install()
  else process.exitCode = 1
} catch {
  // Parser diagnostics may contain private profile data. The shell supplies a localized error.
  process.exitCode = 1
}
