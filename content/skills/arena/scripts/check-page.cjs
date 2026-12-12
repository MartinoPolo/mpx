// Drives an arena page headlessly against an in-memory ArtifactData fake and checks the keymap, accept
// rules and review states of each mode (references/rules.md). Run it after changing the page:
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
// four consecutive plain lines of the first file, the ones every check works on, and their section's heading row
function firstLines() {
  const [documentId, document] = byOrder(Object.entries(seed.docs))[0]
  for (const [sectionId, section] of byOrder(Object.entries(document.sections))) {
    if (section.yaml || section.include || section.lead) continue
    const lines = byOrder(Object.entries(document.lines).filter(([, line]) => line.section === sectionId && !line.host))
    if (lines.length >= 4) return { documentId, headingId: 'sec.' + sectionId, lines: lines.slice(0, 4).map(([id, line]) => ({ id, text: line.text })) }
  }
  throw new Error('The first file needs a titled section with four plain lines')
}

function proposal(documentId, line, order, variants) {
  return { v: 2, doc: documentId, kind: 'replace', line: line.id, base: line.text, confidence: 'high', why: 'Checked by check-page.', sources: [], status: 'open', order, batch: 'check',
    variants: variants.map((text, index) => ({ label: 'Variant ' + (index + 1), text, author: 'claude' })) }
}

function installFake({ seedJson, mode, phase, viewer }) {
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
  const user = { async me() { return viewer || { id: 'u1', name: 'Curator', isOwner: true } }, async can() { return true } }
  window.__arenaData = data
  window.__arenaMode = mode
  window.claude = { use: async name => (name === 'db' ? database : name === 'user' ? user : null) }
}

const results = []
const check = (name, passed, detail) => results.push(`${passed ? 'PASS' : 'FAIL'} ${name}${passed ? '' : ' :: ' + JSON.stringify(detail)}`)

async function openPage(browser, html, scenario) {
  const page = await browser.newPage()
  page.on('pageerror', error => results.push(`FAIL ${scenario.name}: page error ${error.message}`))
  await page.addInitScript(installFake, { seedJson: JSON.stringify(scenario.seed), mode: scenario.mode, phase: scenario.phase, viewer: scenario.viewer })
  await page.route('**/arena-under-check.html', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }))
  await page.goto('http://arena.test/arena-under-check.html', { timeout: 20000 })
  await page.waitForSelector('textarea.lt:not([readonly])', { timeout: 15000 })
  const helpers = {
    pick: id => page.evaluate(id => { const vote = window.__arenaData.votes && window.__arenaData.votes.u1; return vote && vote.picks && vote.picks[id] ? vote.picks[id].pick : null }, id),
    text: id => page.evaluate(id => { for (const document of Object.values(window.__arenaData.docs)) if (document.lines && document.lines[id]) return document.lines[id].text; return null }, id),
    proposalStatus: id => page.evaluate(id => window.__arenaData.proposals[id].status, id),
    attention: id => page.evaluate(id => { for (const document of Object.values(window.__arenaData.docs)) if (document.lines && document.lines[id]) return !!document.lines[id].attention; return null }, id),
    noteBoxFocused: agent => page.evaluate(agent => { const element = document.activeElement; return !!element && element.matches('textarea.note-in') && element.hasAttribute('data-agent') === agent }, agent),
    // a row's own background once nothing hovers or focuses it, as [red, green, blue, alpha]
    background: selector => page.evaluate(selector => {
      document.activeElement.blur()
      const context = document.createElement('canvas').getContext('2d')
      context.fillStyle = getComputedStyle(document.querySelector(selector)).backgroundColor
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data]
    }, selector),
    leftCount: () => page.evaluate(() => Number(document.querySelector('.docprogress b').textContent)),
    active: () => page.evaluate(() => { const element = document.activeElement; const row = element.closest && element.closest('.row'); return { row: element.dataset.row || null, line: element.dataset.line || null, inRow: row ? row.dataset.row : null, tag: element.tagName } }),
    visibleRows: () => page.$$eval('.row[data-row]', rows => rows.filter(row => row.offsetParent).map(row => row.dataset.row)),
    settle: () => page.waitForTimeout(300),
  }
  return { page, ...helpers }
}

const reddish = ([red, green, blue, alpha]) => alpha > 0 && red > green && red > blue
const sameColour = (first, second) => first.every((value, index) => Math.abs(value - second[index]) <= 2)

async function checkTeam(browser, html, phase, documentId, headingId, lines) {
  const name = 'team ' + phase
  const { page, pick, text, attention, noteBoxFocused, background, leftCount, active, visibleRows, settle } = await openPage(browser, html, { name, seed, mode: 'team', phase: phase === 'open' ? 'open' : null })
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
  for (const retired of ['k', 'o', 'n', 'e', 'd']) await page.keyboard.press(retired)
  await settle()
  check(`${name}: retired letter keys do nothing`, (await pick(c)) === null && (await text(c)) === lines[2].text && (await active()).row === c, { pick: await pick(c), active: await active() })
  await page.keyboard.press('w')
  await settle()
  const marked = await attention(c)
  await page.keyboard.press('w')
  await settle()
  check(`${name}: W toggles the closer-look mark`, marked === true && (await attention(c)) === false, { marked, after: await attention(c) })
  await page.keyboard.press('a')
  await settle()
  check(`${name}: A opens the note for the agent`, await noteBoxFocused(true), await active())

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
  await page.keyboard.press('Escape')

  check(`${name}: no approve-all button`, (await page.$$('[data-act="approveFile"]')).length === 0)
  check(`${name}: no add-lines box until a + opens one`, (await page.$$('.addline')).length === 0, (await page.$$('.addline')).length)

  if (phase === 'open') {
    await page.focus(`.row[data-row="${c}"]`)
    await page.keyboard.press('Delete')
    await settle()
    check(`${name}: Delete drops on the first press and moves on`, (await pick(c)) === 'drop' && (await active()).row === nextOf(c), { pick: await pick(c), active: await active() })
    const dropped = await background(`.row[data-row="${c}"]`)
    check(`${name}: a dropped line is tinted red`, reddish(dropped), dropped)
    await page.focus(`.row[data-row="${c}"]`)
    await page.keyboard.press('Delete')
    await settle()
    check(`${name}: Delete on a dropped line restores it`, (await pick(c)) === null, await pick(c))
  } else {
    await page.focus(`.row[data-row="${c}"]`)
    await page.keyboard.press('Delete')
    await settle()
    check(`${name}: Delete deletes on the first press and moves on`, (await text(c)) === null && (await active()).row === nextOf(c), { text: await text(c), active: await active() })
    await page.keyboard.press('Control+z')
    await settle()
    check(`${name}: Ctrl+Z brings the deleted line back`, (await text(c)) === lines[2].text, await text(c))

    const before = await leftCount()
    const headingApprove = `.row[data-row="${headingId}"] .mine [data-act="approve"]`
    check(`${name}: a heading has the approve control`, !!(await page.$(headingApprove)))
    await page.click(headingApprove)
    await settle()
    check(`${name}: approving a heading counts in the progress`, (await pick(headingId)) === 'keep' && (await leftCount()) === before - 1, { pick: await pick(headingId), before, after: await leftCount() })

    await page.hover(`.row[data-row="${b}"]`)
    await page.click(`.row[data-row="${b}"] .add-after`)
    await page.keyboard.type('Inserted by check-page.')
    await page.keyboard.press('Enter')
    await settle()
    const order = await page.evaluate(([documentId, sectionId]) => Object.entries(window.__arenaData.docs[documentId].lines).filter(([, line]) => line.section === sectionId).sort((x, y) => x[1].order - y[1].order).map(([, line]) => line.text), [documentId, headingId.slice(4)])
    check(`${name}: the + under a line adds lines right after it`, order[order.indexOf(lines[1].text) + 1] === 'Inserted by check-page.', order)

    for (let guard = 0; guard < 40; guard++) {
      const button = await page.$('section.sticker [data-act="approve"][aria-pressed="false"]')
      if (!button) break
      await button.click()
      await settle()
    }
    check(`${name}: a fully approved file shows the done state`, !!(await page.$('section.sticker.file-done')) && !!(await page.$(`#nav .tab.done[data-v="${documentId}"]`)))
  }
  await page.close()
}

// a colleague who is not the admin: A opens their team note, Delete drops
async function checkColleague(browser, html, lines) {
  const name = 'team open, colleague'
  const colleagueSeed = JSON.parse(JSON.stringify(seed))
  colleagueSeed.people = { u1: { name: 'Colleague', order: 1 }, u2: { name: 'Curator', order: 2 } }
  colleagueSeed.grants = { admin: { uid: 'u2', at: 1 } }
  const { page, pick, noteBoxFocused, active, settle } = await openPage(browser, html, { name, seed: colleagueSeed, mode: 'team', phase: 'open', viewer: { id: 'u1', name: 'Colleague', isOwner: false } })
  const [a, b] = lines.map(line => line.id)
  await page.focus(`.row[data-row="${a}"]`)
  await page.keyboard.press('a')
  await settle()
  check(`${name}: A opens the team note`, await noteBoxFocused(false), await active())
  await page.focus(`.row[data-row="${b}"]`)
  await page.keyboard.press('w')
  await page.keyboard.press('Delete')
  await settle()
  check(`${name}: Delete drops the line`, (await pick(b)) === 'drop', await pick(b))
  await page.close()
}

async function checkSolo(browser, html, documentId, headingId, lines) {
  const name = 'solo'
  const [a, b, c, d] = lines
  const soloSeed = JSON.parse(JSON.stringify(seed))
  soloSeed.proposals = {
    'check-one': proposal(documentId, a, 0, [a.text + ' (suggested)']),
    'check-two': proposal(documentId, b, 1, [b.text + ' (suggested)']),
    'check-three': Object.assign(proposal(documentId, c, 2, []), { kind: 'delete' }),
  }
  const soloHtml = html.replace(/mode:"team"/, 'mode:"solo"')
  const { page, pick, text, attention, noteBoxFocused, background, proposalStatus, active, visibleRows, settle } = await openPage(browser, soloHtml, { name, seed: soloSeed, mode: 'solo' })
  await settle()

  check(`${name}: lines without a suggestion start approved`, (await pick(d.id)) === 'keep', await pick(d.id))
  check(`${name}: an unchanged heading starts approved`, (await pick(headingId)) === 'keep' && !!(await page.$(`.row[data-row="${headingId}"].st-accepted .mine [data-act="approve"][aria-pressed="true"]`)), await pick(headingId))
  check(`${name}: changed lines wait for the reviewer`, (await pick(a.id)) === null && (await pick(b.id)) === null && (await pick(c.id)) === null, [await pick(a.id), await pick(b.id), await pick(c.id)])
  check(`${name}: suggestions start folded`, (await page.$$('.sg-alt')).length === 0, (await page.$$('.sg-alt')).length)
  check(`${name}: no team controls`, (await page.$$('[data-act="openTeam"],[data-act="joinStart"],[data-act="requestAdmin"],[data-act="toggleManage"]')).length === 0)
  check(`${name}: no approve-all button`, (await page.$$('[data-act="approveFile"]')).length === 0)
  await page.click(`[data-act="toggleSuggestionFold"][data-sg="check-one"]`)
  check(`${name}: Show unfolds the suggestion`, (await page.$$('.sg-alt')).length === 1, (await page.$$('.sg-alt')).length)

  await page.focus(`.row[data-row="${a.id}"]`)
  await page.keyboard.press('Enter')
  await settle()
  check(`${name}: Enter on a suggestion opens its wording`, await page.evaluate(() => document.activeElement.matches('textarea.sg-text')), await active())
  await page.keyboard.press('Enter')
  await settle()
  check(`${name}: Enter there takes the suggested wording and approves`, (await text(a.id)) === a.text + ' (suggested)' && (await pick(a.id)) === 'keep' && (await proposalStatus('check-one')) === 'accepted', { text: await text(a.id), pick: await pick(a.id) })

  await page.focus(`.row[data-row="${b.id}"]`)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await settle()
  check(`${name}: Enter in a folded line's box keeps the original and approves`, (await text(b.id)) === b.text && (await pick(b.id)) === 'keep' && (await proposalStatus('check-two')) === 'rejected', { text: await text(b.id), pick: await pick(b.id), status: await proposalStatus('check-two') })

  await page.click(`[data-act="toggleSuggestionFold"][data-sg="check-three"]`)
  await page.mouse.move(0, 0)
  const proposed = await background(`.row.sg-before[data-row="${c.id}"]`)
  const rows = await visibleRows()
  await page.focus(`.row[data-row="${c.id}"]`)
  await page.keyboard.press('Delete')
  await settle()
  check(`${name}: Delete confirms a proposed deletion on the first press`, (await text(c.id)) === null && (await proposalStatus('check-three')) === 'accepted' && (await active()).row === rows[rows.indexOf(c.id) + 1], { text: await text(c.id), active: await active() })
  await page.click('details.draft-removed>summary')
  const deleted = await background('details.draft-removed .r1gone')
  check(`${name}: a deleted line is tinted red, a proposed deletion is not`, reddish(deleted) && !reddish(proposed) && !sameColour(deleted, proposed), { deleted, proposed })

  await page.focus(`.row[data-row="${d.id}"]`)
  await page.keyboard.press('Delete')
  await settle()
  check(`${name}: Delete deletes a line on the first press`, (await text(d.id)) === null, await text(d.id))
  await page.keyboard.press('Control+z')
  await settle()
  check(`${name}: Ctrl+Z brings it back`, (await text(d.id)) === d.text, await text(d.id))
  check(`${name}: a file with nothing left to address shows the done state`, !!(await page.$('section.sticker.file-done')), await page.evaluate(() => document.querySelector('.docprogress').textContent))

  await page.focus(`.row[data-row="${d.id}"]`)
  await page.keyboard.press('w')
  await settle()
  check(`${name}: W marks the line`, (await attention(d.id)) === true, await attention(d.id))
  await page.focus(`.row[data-row="${d.id}"]`)
  await page.keyboard.press('a')
  await settle()
  check(`${name}: A opens a note for the agent`, await noteBoxFocused(true), await active())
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
  const { documentId, headingId, lines } = firstLines()
  const browser = await chromium.launch()
  try {
    await checkTeam(browser, html, 'prep', documentId, headingId, lines)
    await checkTeam(browser, html, 'open', documentId, headingId, lines)
    await checkColleague(browser, html, lines)
    await checkSolo(browser, html, documentId, headingId, lines)
    await checkPlain(browser, html, documentId)
  } finally {
    await browser.close()
    console.log(results.join('\n'))
  }
  if (results.some(result => result.startsWith('FAIL'))) process.exitCode = 1
})().catch(error => { console.error(error); process.exit(1) })
