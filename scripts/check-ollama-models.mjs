// Release-time review aid for the Ollama models the Models panel suggests.
// Reads the public library pages and only reports: it always exits 0.
import { readFileSync } from 'node:fs'

const starters = JSON.parse(
  readFileSync(new URL('../src/shared/ollama-starters.json', import.meta.url), 'utf8')
)

async function check({ id, size }) {
  const url = `https://ollama.com/library/${id}`
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
    if (res.status === 404) return `MISSING  ${id}: no longer in the library (${url})`
    if (!res.ok) return `UNKNOWN  ${id}: HTTP ${res.status} (${url})`
    const updated = (await res.text()).match(/>\s*Updated ([^<]+?)\s*</)?.[1] ?? 'at an unknown time'
    const stale = /\byears?\b/.test(updated) ? 'REVIEW ' : 'OK     '
    return `${stale}  ${id} (${size}): updated ${updated}`
  } catch (err) {
    return `UNKNOWN  ${id}: ${err.message} (${url})`
  }
}

for (const line of await Promise.all(starters.map(check))) console.log(line)
console.log(
  '\nThis cannot tell whether a better model exists: browse https://ollama.com/search?c=tools&o=newest'
)
