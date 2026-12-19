import { promises as fs } from 'node:fs'
import path from 'node:path'

// Only a missing file means a new profile. Never save defaults over unreadable user data.
export async function readProfile(file, fallback) {
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
  const name = path.basename(file)
  const invalid = () => new Error(`Cannot load ${name}. Repair it or restore a backup before restarting Echo.`)
  let value
  try { value = JSON.parse(raw) } catch { throw invalid() }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  if (name === 'auth.json' && value.password != null) {
    const { hash, salt } = value.password
    if (!/^[a-f0-9]{128}$/i.test(hash) || !/^[a-f0-9]{32}$/i.test(salt)) throw invalid()
  }
  if (Object.hasOwn(value, 'requirePassword') && typeof value.requirePassword !== 'boolean') throw invalid()
  return value
}

export async function validateProfile(root) {
  for (const file of ['config.json', 'data/auth.json', 'data/state.json']) await readProfile(path.join(root, file))
}
