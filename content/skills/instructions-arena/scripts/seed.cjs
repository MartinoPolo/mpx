// Turns a round's local draft.json and sources.md into arena seed documents: one `docs/<id>.json`
// per file, one `choices/<id>.json` per decision, one `proposals/<id>.json` per proposed change,
// plus `content/sources.json`. Write each
// with ArtifactData (collection = folder). Only for an empty database: edits made in the arena
// live in its database, not here.
const fs = require('fs')
const path = require('path')

const [, , roundDirectory, outputDirectory] = process.argv
if (!roundDirectory || !outputDirectory) {
  console.error('Usage: node seed.cjs <round-directory> <output-directory>')
  process.exit(1)
}

const draft = JSON.parse(fs.readFileSync(path.join(roundDirectory, 'draft.json'), 'utf8'))
const written = []
const choices = draft.choices || {}

// A line or document names the decision it follows, or `decision:option` for one of its options; the
// arena flags it once that decision changes (see references/draft-format.md).
const dependency = reference => {
  if (!reference) return {}
  const [choiceId, optionId] = reference.split(':')
  const choice = choices[choiceId]
  if (!choice) throw new Error('Unknown decision: ' + choiceId)
  if (optionId && !(choice.options || []).some(option => option.id === optionId)) throw new Error('Unknown option: ' + reference)
  return { dep: { choice: choiceId, pick: optionId || choice.picked || null, rev: 1 } }
}

function writeDocument(collection, id, body) {
  const directory = path.join(outputDirectory, collection)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify(body, null, 1))
  written.push(`${collection}/${id}`)
}

draft.docs.forEach((doc, documentIndex) => {
  const sections = {}
  const lines = {}
  doc.sections.forEach((section, sectionIndex) => {
    sections[section.id] = { title: section.title, order: sectionIndex, rev: 1, ...(section.yaml ? { yaml: true } : {}), ...(section.lead ? { lead: true } : {}), ...(section.include ? { include: section.include } : {}) }
    const sectionLines = section.lines || []
    sectionLines.forEach(([id, text, src, why, dep, indent, host], lineIndex) => {
      lines[id] = { section: section.id, text, src, why, order: lineIndex, rev: 1, ...dependency(dep), ...(indent ? { indent: 1 } : {}), ...(host ? { host } : {}) }
    })
  })
  const { id, title, path: filePath, icon, blurb, group, dep, plain } = doc
  writeDocument('docs', id, { title, path: filePath, icon, blurb, order: documentIndex, sections, lines, ...(group ? { group } : {}), ...(plain ? { plain: true } : {}), ...dependency(dep) })
})
Object.entries(choices).forEach(([id, choice], choiceIndex) => {
  writeDocument('choices', id, { order: choiceIndex, rev: 1, ...choice })
})
// an agent's proposed changes, as a solo review starts: each becomes an open suggestion on its line
const lineTexts = new Map(draft.docs.flatMap(doc => doc.sections.flatMap(section => (section.lines || []).map(([id, text]) => [id, text]))))
Object.entries(draft.proposals || {}).forEach(([id, proposal], proposalIndex) => {
  if (proposal.line && !lineTexts.has(proposal.line)) throw new Error('Unknown line in proposal ' + id + ': ' + proposal.line)
  const base = proposal.line ? { base: lineTexts.get(proposal.line) } : {}
  writeDocument('proposals', id, { v: 2, status: 'open', order: proposalIndex, sources: [], ...base, ...proposal })
})
writeDocument('content', 'sources',{ markdown: fs.readFileSync(path.join(roundDirectory, 'sources.md'), 'utf8') })

console.log(written.join('\n'))
