// Freezes an arena's current draft as a version: reads exported `docs` and `versions` and writes
// `versions/v<n>.json` into the output folder when the text differs from the latest version. Write
// that file with ArtifactData (collection `versions`). The snapshot fields match `snapshotOf` in
// assets/arena.html, so a version frozen here equals one frozen in the page.
const fs = require('fs')
const path = require('path')

const [, , docsDirectory, versionsDirectory, outputDirectory, label = '', agent = ''] = process.argv
if (!docsDirectory || !versionsDirectory || !outputDirectory) {
  console.error('Usage: node freeze.cjs <export>/docs <export>/versions <output-directory> [label] [agent name]')
  process.exit(1)
}

const readFolder = directory => fs.existsSync(directory)
  ? fs.readdirSync(directory).filter(name => name.endsWith('.json')).map(name => ({ id: name.slice(0, -5), body: JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')) }))
  : []

const keepFields = (object, keys) => keys.reduce((result, key) => {
  if (object[key] !== undefined && object[key] !== null && object[key] !== false) result[key] = object[key]
  return result
}, {})

function snapshotOf(body) {
  const sections = {}
  const lines = {}
  Object.entries(body.sections || {}).forEach(([id, section]) => { sections[id] = keepFields(section, ['title', 'order', 'lead', 'include', 'yaml']) })
  Object.entries(body.lines || {}).forEach(([id, line]) => { lines[id] = keepFields(line, ['text', 'section', 'order', 'indent', 'host']) })
  return keepFields({ title: body.title, order: body.order, sections, lines }, ['title', 'order', 'sections', 'lines'])
}

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value)
const canonical = value => JSON.stringify(value, (key, inner) => isPlainObject(inner)
  ? Object.keys(inner).sort().reduce((sorted, innerKey) => { sorted[innerKey] = inner[innerKey]; return sorted }, {})
  : inner)

const files = {}
readFolder(docsDirectory).forEach(({ id, body }) => { files[id] = snapshotOf(body) })
const latest = readFolder(versionsDirectory).map(({ body }) => body).filter(version => version.n && version.files).sort((a, b) => b.n - a.n)[0]

if (latest && canonical(latest.files) === canonical(files)) {
  console.log(`Unchanged since v${latest.n}; nothing to write.`)
  process.exit(0)
}
const number = (latest ? latest.n : 0) + 1
const version = { n: number, at: Date.now(), label: label.trim(), files, ...(agent ? { agent } : {}) }
fs.mkdirSync(path.join(outputDirectory, 'versions'), { recursive: true })
const target = path.join(outputDirectory, 'versions', `v${number}.json`)
fs.writeFileSync(target, JSON.stringify(version))
console.log(target)
