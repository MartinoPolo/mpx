// Drives an arena page headlessly against an in-memory ArtifactData fake and checks the keymap and
// accept rules of each mode (references/rules.md, Keyboard). Run it after changing the page:
//   node check-page.cjs <page.html> <seed directory>
// The seed directory is seed.cjs output. Playwright is resolved from the current directory, so run it
// from a project that has `playwright` or `@playwright/test` installed.
const { createRequire } = require('module')
const fs = require('fs')
const path = require('path')

const [pageFile, seedDirectory] = process.argv.slice(2)
if (!pageFile || !seedDirectory) {
  console.error('Usage: node check-page.cjs <page.html> <seed directory>')
  process.exit(1)
}

function loadChromium() {
  const requireHere = createRequire(path.join(process.cwd(), 'package.json'))
  for (const name of ['playwright', '@playwright/test']) {
    try { return requireHere(name).chromium } catch {}
  }
  console.error('Playwright not found from ' + process.cwd() + '; run from a project that installs it.')
  process.exit(1)
}

const seed = {}
for (const collection of fs.readdirSync(seedDirectory)) {
  seed[collection] = {}
  for (const file of fs.readdirSync(path.join(seedDirectory, collection))) {
    seed[collection][file.replace(/\.json$/, '')] = JSON.parse(fs.readFileSync(path.join(seedDirectory, collection, file), 'utf8'))
  }
}

const byOrder = entries => entries.sort((a, b) => (a[1].order || 0) - (b[1].order || 0))
// four consecutive plain lines of the first file, the ones every check works on
function firstLines() {
  const [documentId, document] = byOrder(Object.entries(seed.docs))[0]
  for (const [sectionId, section] of byOrder(Object.entries(document.sections))) {
    if (section.yaml || section.include) continue
    const lines = byOrder(Object.entries(document.lines).filter(([, line]) => line.section === sectionId && !line.host))
    if (lines.length >= 4) return { documentId, lines: lines.slice(0, 4).map(([id, line]) => ({ id, text: line.text })) }
  }
  throw new Error('The first file needs a section with four plain lines')
}

function proposal(documentId, line, order, variants) {
  return { v: 2, doc: documentId, kind: 'replace', line: line.id, base: line.text, confidence: 'high', why: 'Checked by check-page.', sources: [], status: 'open', order, batch: 'check',
    variants: variants.map((text, index) => ({ label: 'Variant ' + (index + 1), text, author: 'claude' })) }
}

function installFake({ seedJson, mode, phase }) {
  const data = JSON.parse(seedJson)
  data.state = data.state || {}
  if (phase) data.state.phase = { phase }
  const listeners = {}
  const copy = value => JSON.parse(JSON.stringify(value))
  const emit = collection => (listeners[collection] || []).forEach(listener => listener({ docs: Object.keys(data[collection] || {}).map(id => ({ id, data: () => copy(data[collection][id]) })) }))
  const database = {
    collection: collection => ({
      onSnapshot(listener) { (listeners[collection] = listeners[collection] || []).push(listener); setTimeout(() => emit(collection), 0); return () => {} },
      doc: id => ({
        async set(value) { data[collection] = data[collection] || {}; data[collection][id] = copy(value); setTimeout(() => emit(collection), 0) },
        async delete() { if (data[collection]) delete data[collection][id]; setTimeout(() => emit(collection), 0) },
        async get() { const value = data[collection] && data[collection][id]; return { exists: !!value, data: () => value } },
      }),
    }),
  }
  const user = { async me() { return { id: 'u1', name: 'Curator', isOwner: true } }, async can() { return true } }
  window.__arenaData = data
  window.__arenaMode = mode
  window.claude = { use: async name => (name === 'db' ? database : name === 'user' ? user : null) }
}

const results = []
const check = (name, passed, detail) => results.push(`${passed ? 'PASS' : 'FAIL'} ${name}${passed ? '' : ' :: ' + JSON.stringify(detail)}`)

async function openPage(browser, html, scenario) {
  const page = await browser.newPage()
  page.on('pageerror', error => results.push(`FAIL ${scenario.name}: page error ${error.message}`))
  await page.addInitScript(installFake, { seedJson: JSON.stringify(scenario.seed), mode: scenario.mode, phase: scenario.phase })
  await page.route('**/arena-under-check.html', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }))
  await page.goto('http://arena.test/arena-under-check.html', { timeout: 20000 })
  await page.waitForSelector('textarea.lt:not([readonly])', { timeout: 15000 })
  const helpers = {
    pick: id => page.evaluate(id => { const vote = window.__arenaData.votes && window.__arenaData.votes.u1; return vote && vote.picks && vote.picks[id] ? vote.picks[id].pick : null }, id),
    text: id => page.evaluate(id => { for (const document of Object.values(window.__arenaData.docs)) if (document.lines && document.lines[id]) return document.lines[id].text; return null }, id),
    proposalStatus: id => page.evaluate(id => window.__arenaData.proposals[id].status, id),
    active: () => page.evaluate(() => { const element = document.activeElement; const row = element.closest && element.closest('.row'); return { row: element.dataset.row || null, line: element.dataset.line || null, inRow: row ? row.dataset.row : null, tag: element.tagName } }),
    visibleRows: () => page.$$eval('.row[data-row]', rows => rows.filter(row => row.offsetParent).map(row => row.dataset.row)),
    settle: () => page.waitForTimeout(300),
  }
  return { page, ...helpers }
}

async function checkTeam(browser, html, phase, lines) {
  const name = 'team ' + phase
  const { page, pick, text, active, visibleRows, settle } = await openPage(browser, html, { name, seed, mode: 'team', phase: phase === 'open' ? 'open' : null })
  const rows = await visibleRows()
  const nextOf = id => rows[rows.indexOf(id) + 1]
  const [a, b, c, d] = lines.map(line => line.id)

  await page.click(`textarea.lt[data-line="${a}"]`)
  await page.keyboard.press('Control+End')
  await page.keyboard.type(' edited')
  await page.keyboard.press('Enter')
  await settle()
  const afterEnter = await active()
  if (phase === 'prep') check(`${name}: Enter saves the edit`, (await text(a)) === lines[0].text + ' edited', await text(a))
  check(`${name}: Enter accepts the line`, (await pick(a)) === (phase === 'prep' ? 'keep' : 'edit'), await pick(a))
  check(`${name}: Enter focuses the next row`, afterEnter.row === nextOf(a), afterEnter)

  await page.click(`textarea.lt[data-line="${b}"]`)
  await page.keyboard.press('Enter')
  await settle()
  check(`${name}: Enter on an unchanged line keeps it`, (await pick(b)) === 'keep', await pick(b))

  await page.focus(`.row[data-row="${c}"]`)
  await page.keyboard.press('F2')
  check(`${name}: F2 edits the focused row`, (await active()).line === c, await active())
  await page.keyboard.press('Escape')
  check(`${name}: Esc returns to the row`, (await active()).row === c, await active())
  await page.keyboard.press('a')
  await settle()
  check(`${name}: A keeps the line`, (await pick(c)) === 'keep', await pick(c))
  check(`${name}: A moves to the next row`, (await active()).row === nextOf(c), await active())

  await page.click(`textarea.lt[data-line="${d}"]`)
  await page.keyboard.press('Control+End')
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(100)
  const crossed = await active()
  check(`${name}: ArrowDown on the last line edits the next line`, crossed.tag === 'TEXTAREA' && crossed.inRow === nextOf(d), crossed)
  check(`${name}: crossing accepts nothing`, (await pick(d)) === null, await pick(d))
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(100)
  check(`${name}: ArrowUp on the first line edits the previous line`, (await active()).inRow === d, await active())

  if (phase === 'open') {
    await page.keyboard.press('Escape')
    await page.keyboard.press('k')
    await settle()
    check(`${name}: K stays an alias of A`, (await pick(d)) === 'keep', await pick(d))
    const target = (await active()).row
    await page.keyboard.press('d')
    await settle()
    check(`${name}: D drops and moves on`, (await pick(target)) === 'drop' && (await active()).row === nextOf(target), { pick: await pick(target), active: await active() })
  }
  await page.close()
}

async function checkSolo(browser, html, documentId, lines) {
  const name = 'solo'
  const [a, b, c, d] = lines
  const soloSeed = JSON.parse(JSON.stringify(seed))
  soloSeed.proposals = {
    'check-one': proposal(documentId, a, 0, [a.text + ' (suggested)']),
    'check-two': proposal(documentId, b, 1, [b.text + ' (suggested)']),
  }
  const soloHtml = html.replace(/mode:"team"/, 'mode:"solo"')
  const { page, pick, text, proposalStatus, active, visibleRows, settle } = await openPage(browser, soloHtml, { name, seed: soloSeed, mode: 'solo' })
  await settle()

  check(`${name}: lines without a suggestion start approved`, (await pick(c.id)) === 'keep' && (await pick(d.id)) === 'keep', [await pick(c.id), await pick(d.id)])
  check(`${name}: changed lines wait for the reviewer`, (await pick(a.id)) === null && (await pick(b.id)) === null, [await pick(a.id), await pick(b.id)])
  check(`${name}: suggestions start folded`, (await page.$$('.sg-alt')).length === 0, (await page.$$('.sg-alt')).length)
  check(`${name}: no team controls`, (await page.$$('[data-act="openTeam"],[data-act="joinStart"],[data-act="requestAdmin"],[data-act="toggleManage"]')).length === 0)
  await page.click(`[data-act="toggleSuggestionFold"][data-sg="check-one"]`)
  check(`${name}: Show unfolds the suggestion`, (await page.$$('.sg-alt')).length === 1, (await page.$$('.sg-alt')).length)

  await page.focus(`.row[data-row="${a.id}"]`)
  await page.keyboard.press('a')
  await settle()
  check(`${name}: A takes the suggested wording and approves`, (await text(a.id)) === a.text + ' (suggested)' && (await pick(a.id)) === 'keep' && (await proposalStatus('check-one')) === 'accepted', { text: await text(a.id), pick: await pick(a.id) })

  await page.focus(`.row[data-row="${b.id}"]`)
  await page.keyboard.press('o')
  await settle()
  check(`${name}: O keeps the original and approves`, (await text(b.id)) === b.text && (await pick(b.id)) === 'keep' && (await proposalStatus('check-two')) === 'rejected', { text: await text(b.id), pick: await pick(b.id) })

  const rows = await visibleRows()
  await page.focus(`.row[data-row="${c.id}"]`)
  await page.keyboard.press('d')
  await settle()
  check(`${name}: one D only arms the delete`, (await text(c.id)) === c.text, await text(c.id))
  await page.keyboard.press('d')
  await settle()
  check(`${name}: a second D deletes and moves on`, (await text(c.id)) === null && (await active()).row === rows[rows.indexOf(c.id) + 1], { text: await text(c.id), active: await active() })

  await page.focus(`.row[data-row="${d.id}"]`)
  await page.keyboard.press('r')
  await settle()
  const noteBox = await page.evaluate(() => document.activeElement.tagName === 'TEXTAREA' && !document.activeElement.classList.contains('lt'))
  check(`${name}: R opens a note for the agent`, noteBox, await active())
  await page.close()
}

// a plain file is written out as typed: bullets stay as written, a nested line continues the line above
async function checkPlain(browser, html, documentId) {
  const name = 'plain file'
  const plainSeed = JSON.parse(JSON.stringify(seed))
  const document = plainSeed.docs[documentId]
  const sectionId = byOrder(Object.entries(document.sections)).find(([, section]) => !section.yaml && !section.include)[0]
  document.plain = true
  document.lines = {
    'plain.lead': { section: sectionId, text: 'A paragraph.', order: 0, rev: 1 },
    'plain.term': { section: sectionId, text: '- **Term:** What it is.', order: 1, rev: 1 },
    'plain.avoid': { section: sectionId, text: '_Avoid:_ other word', order: 2, rev: 1, indent: 1 },
  }
  const { page, settle } = await openPage(browser, html, { name, seed: plainSeed, mode: 'team' })
  await page.click(`[data-act="view"][data-v="${documentId}"]`)
  await settle()
  const rows = await page.$$eval('#pv-body .pl', elements => elements.map(element => element.textContent))
  const at = rows.indexOf('A paragraph.')
  check(`${name}: lines are written out as typed`, at >= 0 && rows.slice(at, at + 4).join('|') === 'A paragraph.| |- **Term:** What it is.|  _Avoid:_ other word', rows)
  check(`${name}: the preview styles bold and emphasis in place`, (await page.$$eval('#pv-body .pl b', elements => elements.map(element => element.textContent))).includes('Term:') && (await page.$$eval('#pv-body .pl em', elements => elements.map(element => element.textContent))).includes('Avoid:'))
  await page.close()
}

;(async () => {
  const chromium = loadChromium()
  const html = fs.readFileSync(pageFile, 'utf8')
  const { documentId, lines } = firstLines()
  const browser = await chromium.launch()
  try {
    await checkTeam(browser, html, 'prep', lines)
    await checkTeam(browser, html, 'open', lines)
    await checkSolo(browser, html, documentId, lines)
    await checkPlain(browser, html, documentId)
  } finally {
    await browser.close()
  }
  console.log(results.join('\n'))
  if (results.some(result => result.startsWith('FAIL'))) process.exitCode = 1
})().catch(error => { console.error(error); process.exit(1) })
