#!/usr/bin/env node
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const source = await readFile(new URL('../scripts/macos/Install Echo.command', import.meta.url), 'utf8')
const options = source.match(/^while \[ \$# -gt 0 \]; do\n[\s\S]*?^done$/m)?.[0]
const copyApp = source.match(/^if \[ -d "\$SRC\/Echo\.app" \]; then\n[\s\S]*?^fi$/m)?.[0]
const quarantine = source.match(/^APP_PATH="\$TARGET\/Echo\.app"\nif [^\n]*quarantine[^\n]*\n[\s\S]*?^fi$/m)?.[0]
const credentials = source.slice(source.indexOf('ENV_FILE='), source.indexOf('# ── 4.'))
assert.ok(options && copyApp && quarantine && credentials.startsWith('ENV_FILE='), 'Installer fragments must be available for the isolated check')

const catalog = await readFile(new URL('../bin/locales/en.sh', import.meta.url), 'utf8')
const sandbox = await mkdtemp(path.join(os.tmpdir(), 'echo-installer-regression-'))
try {
  const sourceDir = path.join(sandbox, 'package')
  const target = path.join(sandbox, 'Custom Echo')
  await mkdir(path.join(sourceDir, 'Echo.app'), { recursive: true })
  await mkdir(path.join(target, 'Echo.app'), { recursive: true })
  // Run only the option/copy/quarantine fragments; every external operation is recorded.
  const script = `
set -euo pipefail
SRC="$INSTALLER_TEST_SOURCE"
TARGET="$INSTALLER_TEST_DEFAULT"
DO_LAUNCHD=1
DO_OPEN=1
ASSUME_YES=0
UID_NUM=999
${catalog}
MENUBAR_LABEL=com.echo.menubar
record() { printf '%s\\0' "$@" >> "$INSTALLER_TEST_CALLS"; printf '\\0' >> "$INSTALLER_TEST_CALLS"; }
rm() { record rm "$@"; }
ditto() { record ditto "$@"; }
codesign() { record codesign "$@"; }
xattr() { record xattr "$@"; }
launchctl() { record launchctl "$@"; }
ok() { :; }
info() { :; }
warn() { :; }
${options}
${copyApp}
${quarantine}
`
  for (const noLaunchd of [true, false]) {
    const callsFile = path.join(sandbox, noLaunchd ? 'no-launchd.calls' : 'launchd.calls')
    const result = spawnSync('/bin/bash', ['-c', script, 'installer-check', '--target', target, '--no-open', ...(noLaunchd ? ['--no-launchd'] : [])], {
      encoding: 'utf8',
      input: 'y\n',
      timeout: 5000,
      env: { PATH: '', INSTALLER_TEST_SOURCE: sourceDir, INSTALLER_TEST_DEFAULT: path.join(sandbox, 'unused'), INSTALLER_TEST_CALLS: callsFile },
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const calls = (await readFile(callsFile, 'utf8')).split('\0\0').filter(Boolean).map((call) => call.split('\0'))
    assert.deepEqual(calls.filter(([name]) => name === 'rm'), [['rm', '-rf', path.join(target, 'Echo.app')]], 'A custom target must never remove /Applications/Echo.app or another installation')
    assert.deepEqual(calls.filter(([name]) => name === 'ditto'), [['ditto', path.join(sourceDir, 'Echo.app'), path.join(target, 'Echo.app')]])
    assert.equal(calls.find(([name]) => name === 'codesign')?.at(-1), path.join(target, 'Echo.app'))
    assert.ok(calls.some(([name, action]) => name === 'xattr' && action === '-dr'), 'The accepted quarantine action must run before checking its launchd guard')
    assert.deepEqual(calls.filter(([name]) => name === 'launchctl'), noLaunchd ? [] : [['launchctl', 'kickstart', '-k', 'gui/999/com.echo.menubar']], '--no-launchd must also suppress quarantine-triggered restarts')
    console.log(`✓ custom target and quarantine behavior (${noLaunchd ? '--no-launchd' : 'launchd enabled'})`)
  }
  await mkdir(path.join(target, 'data'))
  for (const key of ['fixture-first-key', 'fixture-replacement-key']) {
    const result = spawnSync('/bin/bash', ['-c', `set -euo pipefail
TARGET="$INSTALLER_TEST_TARGET"
ASSUME_YES=1
${catalog}
ok() { :; }
info() { :; }
${credentials}`], {
      encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'en_US.UTF-8', INSTALLER_TEST_TARGET: target, OPENAI_API_KEY: key, OPENAI_BASE_URL: 'https://example.invalid/v1' },
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const envFile = path.join(target, 'data/echo.env')
    assert.match(await readFile(envFile, 'utf8'), /OPENAI_API_KEY=fixture-first-key\n/, 'An upgrade must retain existing credentials')
    assert.equal((await stat(envFile)).mode & 0o777, 0o600)
    console.log(`✓ UTF-8 installer credentials (${key === 'fixture-first-key' ? 'first install' : 'upgrade preserves existing key'})`)
  }
  for (const installer of [source, await readFile(new URL('../install.sh', import.meta.url), 'utf8')]) {
    const plistTemplates = [...installer.matchAll(/cat > "\$[A-Z_]*PLIST" <<PLISTEOF\n([\s\S]*?)\nPLISTEOF/g)]
    assert.equal(plistTemplates.length, 2)
    for (const [, template] of plistTemplates) {
      for (const language of ['zh-CN', 'en']) {
        const plist = spawnSync('/bin/bash', ['-c', 'cat <<PLISTEOF\n' + template + '\nPLISTEOF'], {
          env: { ECHO_DISPLAY_LANGUAGE: language, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
        })
        assert.equal(plist.status, 0, plist.stderr)
        assert.ok(plist.stdout.includes('<key>ECHO_LANGUAGE</key><string>' + language + '</string>'), 'Both launch agents must receive the selected language even when launchd has no shell locale')
      }
    }
    const pref = installer.match(/^ *SAVED_BIND=.*\n[\s\S]*?case "\$SAVED_BIND" in [^\n]+/m)?.[0]
    assert.ok(pref && installer.includes('$BIND_XML'), 'preserve the launchd override in the installed plist')
    for (const [saved, override, expected] of [['', undefined, ''], ['all', undefined, 'all'], ['all', 'local', 'local'], ['', 'all', 'all'], ['all', '', 'local']]) {
      const result = spawnSync('/bin/bash', ['-c', `readSaved() { printf '%s' "$PREVIOUS_BIND"; }
${pref.replace('/usr/libexec/PlistBuddy', 'readSaved')}
printf '%s' "$BIND_XML"`], { encoding: 'utf8', env: { PLIST: 'fixture.plist', PREVIOUS_BIND: saved, ...(override === undefined ? {} : { ECHO_BIND: override }) } })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, expected ? `<key>ECHO_BIND</key><string>${expected}</string>` : '')
    }
  }
  console.log('✓ both installers preserve and override explicit launchd binding preferences')
  const buildMenu = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).scripts['menubar:build']
  for (const arch of ['x86_64', 'arm64']) {
    // A helper compiler failure must not hide a working menu or leave an outdated executable in use.
    const build = spawnSync('/bin/bash', ['-c', `
uname() { printf '%s' "$ARCH"; }
swiftc() {
  printf '%s\\n' "$*"
  if [[ "$*" == *NoteModel.swift* ]]; then touch build/EchoNoteModel; return 1; fi
}
${buildMenu}`], { cwd: sandbox, encoding: 'utf8', env: { PATH: '/bin:/usr/bin', ARCH: arch } })
    assert.equal(build.status, 0, build.stderr)
    const calls = build.stdout.trim().split('\n')
    assert.equal(calls.length, arch === 'arm64' ? 2 : 1)
    assert.match(calls[0], /-o build\/EchoBar /)
    assert.doesNotMatch(calls[0], /NoteModel\.swift/)
    if (arch === 'arm64') assert.match(calls[1], /-parse-as-library -target arm64-apple-macos13\.0 -o build\/EchoNoteModel menubar\/NoteModel\.swift/)
    await assert.rejects(stat(path.join(sandbox, 'build/EchoNoteModel')), { code: 'ENOENT' })
  }
  console.log('✓ Intel skips the model helper and a failed optional build leaves the menu usable')
  await mkdir(path.join(target, 'bin'))
  const cli = path.join(target, 'bin', 'echo')
  await mkdir(path.join(target, 'bin/locales'))
  for (const name of ['echo', 'language.sh', 'cli-format.mjs', 'locales/en.sh', 'locales/zh-CN.sh', 'locales/zh-CN.cli.json']) {
    await copyFile(new URL('../bin/' + name, import.meta.url), path.join(target, 'bin', name))
  }
  await mkdir(path.join(target, 'public/locales'), { recursive: true })
  for (const language of ['en', 'zh-CN']) {
    await copyFile(new URL('../public/locales/' + language + '.json', import.meta.url), path.join(target, 'public/locales', language + '.json'))
    const format = (data) => spawnSync(process.execPath, [path.join(target, 'bin/cli-format.mjs'), 'say', language], { input: JSON.stringify(data), encoding: 'utf8' })
    const deferred = format({ result: { acted: false, skipped: 'quiet_hours' } })
    assert.equal(deferred.status, 0, deferred.stderr)
    assert.doesNotMatch(deferred.stdout, /quiet_hours/)
    if (language === 'en') assert.doesNotMatch(deferred.stdout, /\p{Script=Han}/u)
    else assert.match(deferred.stdout, /静默/)
    const content = 'Meeting with 阿明 — 100% ready'
    assert.ok(format({ result: { acted: true, message: { content } } }).stdout.includes(content))
  }
  const fixture = path.join(sandbox, 'listener-fixture.sh')
  await writeFile(fixture, `pgrep() { return 1; }
curl() { case "$*" in */api/health*) printf %s "$FAKE_HEALTH" ;; */api/summary*) printf %s "$FAKE_SUMMARY" ;; *) return 1 ;; esac; }`)
  for (const [address, lanUrl] of [['127.0.0.1', null], ['0.0.0.0', 'http://192.0.2.2:19444']]) {
    const result = spawnSync('/bin/bash', [cli, 'status'], { encoding: 'utf8', env: {
      HOME: sandbox, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', BASH_ENV: fixture,
      FAKE_HEALTH: JSON.stringify({ ok: true, listener: { address, port: 19444 } }),
      FAKE_SUMMARY: JSON.stringify({ ok: true, listener: { lanUrl } }),
    } })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(address + ':19444'))
    if (lanUrl) assert.ok(result.stdout.includes(lanUrl))
    else assert.doesNotMatch(result.stdout, /同一网络访问|192\.0\.2\./)
  }
  for (const [stored, override, system, expected] of [
    [null, null, 'en_US.UTF-8', 'Usage:'], [null, null, 'zh_CN.UTF-8', '用法:'],
    ['zh-CN', null, 'C', '用法:'], ['zh-CN', 'en', 'zh_CN.UTF-8', 'Usage:'],
    ['en', 'zh-CN', 'C', '用法:'], ['unsupported', null, 'C', '用法:'], ['legacy', null, 'en_US.UTF-8', '用法:'],
  ]) {
    const config = path.join(target, 'config.json')
    if (stored === null) await rm(config, { force: true })
    else await writeFile(config, JSON.stringify(stored === 'legacy' ? {} : { language: stored }))
    const env = { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: sandbox, LANG: system, ECHO_CONFIG: config }
    if (override) env.ECHO_LANGUAGE = override
    const result = spawnSync('/bin/bash', [cli, 'help'], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.startsWith(expected), result.stdout)
    if (expected === 'Usage:') assert.doesNotMatch(result.stdout, /\p{Script=Han}/u)
  }
  const passwordFixture = path.join(sandbox, 'password-fixture.sh')
  const sent = path.join(sandbox, 'sent.json')
  await writeFile(passwordFixture, `curl() {
    case "$*" in
      */api/bootstrap*) printf '%s' "$FAKE_BOOTSTRAP" ;;
      */api/password*) cat > "$SENT_BODY" ;;
      *) return 1 ;;
    esac
  }`)
  for (const hasPassword of [false, true]) {
    const current = hasPassword ? 'existing password' : ''
    const password = 'new pass "with quotes"'
    const result = spawnSync('/bin/bash', [cli, 'passwd'], {
      input: (hasPassword ? current + '\n' : '') + password + '\n', encoding: 'utf8',
      env: { HOME: sandbox, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
        ECHO_LANGUAGE: 'en', BASH_ENV: passwordFixture, SENT_BODY: sent,
        FAKE_BOOTSTRAP: JSON.stringify({ config: { auth: { required: true, passwordSet: hasPassword } } }) },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(await readFile(sent, 'utf8')), { current, password })
    assert.ok(!result.stdout.includes(password) && (!current || !result.stdout.includes(current)))
  }
  console.log('✓ password setup and protected rotation send credentials through stdin')
  console.log('✓ CLI language follows override, profile, and system locale in order')
  console.log('✓ installed CLI reports the real listener and only offers an active LAN address')
} finally {
  await rm(sandbox, { recursive: true, force: true })
}
console.log('Isolated installer checks passed')
