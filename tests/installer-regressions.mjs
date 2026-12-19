#!/usr/bin/env node
import assert from 'node:assert/strict'
import { scryptSync } from 'node:crypto'
import { chmod, copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'echo-installer-regression-')))
try {
  const sourceDir = path.join(sandbox, 'package')
  const home = path.join(sandbox, 'synthetic home')
  const custom = path.join(home, 'Custom Echo & <test>')
  const tools = path.join(sandbox, 'tools')
  const callsFile = path.join(sandbox, 'calls')
  const read = (file) => readFile(file, 'utf8')
  const fixture = async (file, data, mode = 0o600) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, data, { mode })
  }
  const program = (name, data, mode) => fixture(path.join(sourceDir, name), data, mode)
  const callLog = () => read(callsFile)
  const stub = (name, body) => fixture(path.join(tools, name), `#!/bin/bash
printf '%s\\n' "${name} $*" >> "$CALLS"
${body}`, 0o700)
  await mkdir(home)
  await mkdir(tools)
  await symlink(process.execPath, path.join(tools, 'node'))
  await stub('launchctl', `case "$1" in
    print) test -f "$HOME/active-\${2##*/}" ;;
    bootout) rm -f "$HOME/active-\${2##*/}" ;;
    bootstrap)
      label="\${3##*/}"; label="\${label%.plist}"
      if [ -f "$HOME/fail-$label" ]; then rm "$HOME/fail-$label"; exit 1; fi
      touch "$HOME/active-$label" ;;
    kickstart) exit 0 ;;
    *) exit 99 ;;
  esac`)
  await stub('ditto', 'cp -R "$1" "$2"')
  await stub('codesign', 'test "$1" = --verify && test "$BAD_SIGNATURE" != 1')
  await stub('xattr', 'exit 0')
  await stub('sleep', 'exit 0')
  for (const name of ['open', 'curl', 'zsh']) await stub(name, 'exit 99')
  await stub('npm', 'test "$1" = ci && test "$BAD_NPM" != 1 && mkdir -p node_modules && touch node_modules/ready')
  const env = { PATH: tools + ':/usr/bin:/bin', HOME: home, TMPDIR: sandbox, CALLS: callsFile, ECHO_LANGUAGE: 'en', OPENAI_API_KEY: 'fixture-first-key' }
  const cmd = path.join(sourceDir, 'Install Echo.command')
  const run = (args, vars = {}, input = 'y\n') => spawnSync('/bin/bash', args, { encoding: 'utf8', timeout: 15000, env: { ...env, ...vars }, input })
  const install = (vars, offline = true) => run([cmd, '--target', custom, '--no-open', ...(offline ? ['--no-launchd'] : [])], vars)
  const success = result => assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout)
  const failure = result => { assert.ifError(result.error); assert.notEqual(result.status, 0, result.stdout) }
  for (const name of ['bin/echo', 'bin/language.sh', 'bin/install.mjs', 'bin/locales/en.sh', 'bin/locales/zh-CN.sh', 'lib/profile.mjs', 'install.sh']) {
    await program(name, await read(new URL('../' + name, import.meta.url)))
  }
  await program('Install Echo.command', await read(new URL('../scripts/macos/Install Echo.command', import.meta.url)))
  for (const file of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'public/index.html', 'docs/file', 'tests/file', 'node_modules/@modelcontextprotocol/sdk/file', 'lib/mcp.mjs']) await program(file, '')
  for (const cpu of ['arm64', 'x64']) await program(`node_modules/@napi-rs/canvas-darwin-${cpu}/skia.darwin-${cpu}.node`, 'fixture')
  await program('package.json', '{"name":"echo-assistant"}')
  await program('package-lock.json', '{}')
  await program('server.mjs', '// old release')
  for (const name of ['MacOS/EchoBar', 'Helpers/EchoNoteModel']) await program('Echo.app/Contents/' + name, 'fixture', 0o700)

  const profile = name => path.join(custom, name)
  const credentials = profile('data/echo.env')
  const authFile = profile('data/auth.json')
  const config = profile('config.json')
  const launched = path.join(home, 'Library/LaunchAgents')
  const serverPlist = path.join(launched, 'com.echo.chat.plist')
  const menuPlist = path.join(launched, 'com.echo.menubar.plist')
  const plist = file => {
    const converted = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file], { encoding: 'utf8' })
    success(converted)
    return JSON.parse(converted.stdout)
  }
  success(install({ ECHO_PASSWORD: 'fixture-original' }))
  const firstLog = await callLog()
  assert.doesNotMatch(firstLog, /^(?:launchctl|curl|open|npm|zsh) /m)
  assert.match(firstLog, /^codesign --verify --deep --strict --all-architectures /m)
  assert.doesNotMatch(firstLog, /--sign |\/Applications\/Echo.app/)
  assert.match(firstLog, /^xattr -dr com.apple.quarantine /m)
  const originalAuth = await read(authFile)
  const { salt, hash } = JSON.parse(originalAuth).password
  assert.equal(scryptSync('fixture-original', salt, 64).toString('hex'), hash)
  assert.deepEqual(JSON.parse(await read(config)), { language: 'en', requirePassword: true })
  for (const name of [credentials, authFile, config]) assert.equal((await stat(name)).mode & 0o777, 0o600)
  assert.equal((await stat(profile('data'))).mode & 0o777, 0o700)
  for (const name of ['bin/echo', 'Echo.app/Contents/MacOS/EchoBar', 'Echo.app/Contents/Helpers/EchoNoteModel']) assert.ok((await stat(profile(name))).mode & 0o100)
  await assert.rejects(stat(launched), { code: 'ENOENT' })
  console.log('✓ offline installation verifies the app without re-signing and enables private password login')

  await writeFile(callsFile, '')
  success(run([cmd, '--target', custom, '--no-launchd', '--yes']))
  assert.doesNotMatch(await callLog(), /^(?:launchctl|open|curl|npm|xattr -dr) /m, 'An unattended dry install must not launch services, download or remove quarantine')
  await fixture(profile('data/history'), 'preserve me')
  await fixture(config, '{"language":"zh-CN","requirePassword":true,"custom":42}')
  await chmod(credentials, 0o644)
  await program('server.mjs', '// new release')
  await program('lib/mcp.mjs', 'throw Error("broken fixture")')
  failure(install())
  assert.equal(await read(profile('server.mjs')), '// old release')
  await program('lib/mcp.mjs', '')
  const x64 = 'node_modules/@napi-rs/canvas-darwin-x64/skia.darwin-x64.node'
  await rm(path.join(sourceDir, x64))
  failure(install())
  await program(x64, 'fixture')
  failure(install({ BAD_SIGNATURE: '1' }))
  assert.equal(await read(profile('server.mjs')), '// old release')
  failure(run([cmd, '--target', sourceDir]))
  assert.equal(await read(path.join(sourceDir, 'server.mjs')), '// new release')
  for (const name of ['config.json', 'data/auth.json', 'data/state.json']) {
    const saved = await read(profile(name)).catch(() => null)
    await fixture(profile(name), '{"fixture-private-unparseable"')
    const failed = install({ ECHO_PASSWORD: 'new-password' })
    failure(failed)
    assert.doesNotMatch(failed.stdout + failed.stderr, /fixture-private-unparseable|new-password/)
    assert.equal(await read(profile(name)), '{"fixture-private-unparseable"')
    if (saved) await fixture(profile(name), saved)
    else await rm(profile(name))
  }
  await writeFile(callsFile, '')
  success(install({ OPENAI_API_KEY: 'fixture-new-key', ECHO_PASSWORD: 'ignored-on-upgrade', ECHO_LANGUAGE: 'zh-CN', ECHO_BIND: 'all', ECHO_PORT: '19444' }, false))
  assert.match(await callLog(), /launchctl kickstart -k gui\/\d+\/com.echo.menubar/)
  assert.equal((await read(credentials)).includes('fixture-first-key'), true)
  assert.equal((await stat(credentials)).mode & 0o777, 0o600)
  assert.equal(await read(authFile), originalAuth)
  assert.equal(await read(profile('data/history')), 'preserve me')
  assert.equal(JSON.parse(await read(config)).custom, 42)
  assert.equal(await read(profile('server.mjs')), '// new release')
  for (const agent of [serverPlist, menuPlist]) {
    const vars = plist(agent).EnvironmentVariables
    assert.equal(vars.ECHO_LANGUAGE, 'zh-CN')
    assert.equal(vars.ECHO_ROOT, custom)
    assert.equal(vars.ECHO_PORT, '19444')
  }
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_BIND, 'all')
  console.log('✓ upgrades keep data, credentials and custom paths, refusing broken profiles, runtimes and signatures')

  const before = await Promise.all([serverPlist, menuPlist].map(read))
  const fresh = path.join(home, 'Failed fresh installation')
  await fixture(path.join(home, 'fail-com.echo.chat'), '')
  failure(run([cmd, '--target', fresh, '--no-open'], { ECHO_PASSWORD: 'fixture-initial' }))
  for (const name of ['config.json', 'data/auth.json', 'data/echo.env', 'server.mjs']) await assert.rejects(stat(path.join(fresh, name)), { code: 'ENOENT' })
  assert.deepEqual(await Promise.all([serverPlist, menuPlist].map(read)), before)
  await program('server.mjs', '// activation failure')
  await fixture(path.join(home, 'fail-com.echo.menubar'), '')
  failure(install({ ECHO_BIND: 'local' }, false))
  assert.equal(await read(profile('server.mjs')), '// new release')
  assert.deepEqual(await Promise.all([serverPlist, menuPlist].map(read)), before)
  for (const label of ['com.echo.menubar', 'com.echo.chat']) await stat(path.join(home, 'active-' + label))
  assert.deepEqual((await readdir(custom)).filter(n => n.startsWith('.echo-install.')), [])
  success(install({}, false))
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_BIND, 'all')
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_PORT, '19444')
  success(install({ ECHO_BIND: '' }, false))
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_BIND, 'local')
  console.log('✓ failed launchd upgrades restore both services and program files, with saved bind and port preserved')

  const shell = path.join(sourceDir, 'install.sh')
  await fixture(path.join(sourceDir, 'data/echo.env'), 'OPENAI_API_KEY=example')
  await fixture(path.join(sourceDir, 'config.json'), '{"unrelated":true}')
  failure(run([shell, '--no-menubar'], { BAD_NPM: '1' }))
  await stat(path.join(sourceDir, 'node_modules/@modelcontextprotocol/sdk/file'))
  success(run([shell, '--no-menubar'], { ECHO_BIND: 'local' }, 'source-password\n'))
  assert.equal(JSON.parse(await read(path.join(sourceDir, 'config.json'))).requirePassword, true)
  assert.equal(JSON.parse(await read(path.join(sourceDir, 'config.json'))).unrelated, true)
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_ROOT, sourceDir)
  await stat(path.join(sourceDir, 'node_modules/ready'))
  console.log('✓ source setup preserves working dependencies on npm failure and activates requested password login')
  // Exercise the actual uninstaller against an older packaged layout (no helper).
  const uninstallCommand = path.join(sourceDir, 'Uninstall Echo.command')
  await program('Uninstall Echo.command', await read(new URL('../scripts/macos/Uninstall Echo.command', import.meta.url)))
  const uninstall = (dir, answer = 'y\n') => run([uninstallCommand, '--target', dir], {}, answer)
  await writeFile(callsFile, '')
  for (const unsafe of [home, sourceDir, profile('data')]) failure(uninstall(unsafe))
  await symlink(custom, path.join(home, 'alias'))
  failure(uninstall(path.join(home, 'alias') + '/'))
  await fixture(profile('menubar/main.swift'), 'source checkout')
  failure(uninstall(custom))
  await rm(profile('menubar'), { recursive: true })
  success(uninstall(custom, 'n\n'))
  assert.equal(await callLog(), '')
  assert.equal(await read(profile('data/history')), 'preserve me')
  await rm(profile('Echo.app/Contents/Helpers'), { recursive: true })
  await fixture(profile('unrelated.txt'), 'unrelated')
  success(uninstall(custom))
  assert.equal(await read(profile('unrelated.txt')), 'unrelated')
  for (const removed of [profile('data'), profile('Echo.app'), menuPlist]) await assert.rejects(stat(removed), { code: 'ENOENT' })
  assert.equal(plist(serverPlist).EnvironmentVariables.ECHO_ROOT, sourceDir)
  assert.doesNotMatch(await callLog(), /com\.echo\.chat/)
  assert.match(await callLog(), /launchctl bootout gui\/\d+\/com.echo.menubar/)
  console.log('✓ uninstall requires a verified installed copy, preserves unrelated files and other profiles’ services')

  const packager = await read(new URL('../scripts/macos-package.sh', import.meta.url))
  const signing = packager.slice(packager.indexOf('verify_bundle()'), packager.indexOf('ok "$(msg assembled'))
  assert.ok(signing.startsWith('verify_bundle()'))
  const sign = vars => run(['-c', `set -euo pipefail
APP="$TEST_APP"
msg() { echo "$*"; }
ok() { echo "$*"; }
info() { echo "$*"; }
die() { exit 1; }
lipo() { echo "lipo $*"; test "$FAIL_ARCH" != 1; }
codesign() {
  echo "codesign $*"
  case "$1" in
    --force) test "$FAIL_SIGN" != 1 ;;
    --display) echo 'Authority=Developer ID Application: Synthetic' ;;
    --verify) test "$FAIL_VERIFY" != 1 ;;
  esac
}
${signing}`], {
    TEST_APP: path.join(sourceDir, 'Echo.app'), FAIL_ARCH: '0', FAIL_SIGN: '0', FAIL_VERIFY: '0', ...vars,
  })
  const local = sign({})
  success(local)
  assert.match(local.stdout, /local_signed/)
  for (const identity of ['', '-']) failure(sign({ ECHO_SIGN_IDENTITY: identity }))
  const developer = sign({ ECHO_SIGN_IDENTITY: 'Developer ID Application: Synthetic' })
  success(developer)
  assert.equal(developer.stdout.match(/--options runtime --timestamp/g)?.length, 2)
  assert.equal(developer.stdout.match(/-verify_arch arm64 x86_64/g)?.length, 2)
  assert.match(developer.stdout, /Helpers\/EchoNoteModel[\s\S]+--force --sign [^\n]+Echo\.app\n/)
  for (const flag of ['FAIL_ARCH', 'FAIL_SIGN', 'FAIL_VERIFY']) {
    const rejected = sign({ ECHO_SIGN_IDENTITY: 'Developer ID Application: Synthetic', [flag]: '1' })
    failure(rejected)
    assert.doesNotMatch(rejected.stdout, /--sign - |local_signed/)
  }
  console.log('✓ signing requires universal binaries and valid signatures, with no fallback from Developer ID')


  const target = path.join(sandbox, 'CLI fixture')
  await mkdir(target)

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
  const listenerFixture = path.join(sandbox, 'listener-fixture.sh')
  await writeFile(listenerFixture, `pgrep() { return 1; }
curl() { case "$*" in */api/health*) printf %s "$FAKE_HEALTH" ;; */api/summary*) printf %s "$FAKE_SUMMARY" ;; *) return 1 ;; esac; }`)
  for (const [address, lanUrl] of [['127.0.0.1', null], ['0.0.0.0', 'http://192.0.2.2:19444']]) {
    const result = spawnSync('/bin/bash', [cli, 'status'], { encoding: 'utf8', env: {
      HOME: sandbox, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', BASH_ENV: listenerFixture,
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
