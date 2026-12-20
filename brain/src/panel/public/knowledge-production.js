// Static analyses only. Native English fields stay intact; no solve or world-action button here.
import { _ } from './i18n.js'
import { api, badge, button, dateTime, empty, h, kv, loadError, put } from './ui.js'

const STATES = {
  satisfied: _('Meets the calculation targets'), 'needs-external-supply': _('Needs a continuous external supply'), 'requires-forced-flow': _('Relies on supply or discharge outside the graph'), unmet: _('Targets or constraints not met'),
  infeasible: _('Infeasible'), unanchored: _('No valid target'), invalid: _('Input failed the checks'), failed: _('Calculation failed'),
  rejected: _('Input rejected'), calculated: _('Calculated; check the conditions'),
}
const SECTIONS = [
  ['machines', _('Machine counts')], ['energy', _('Running power and steam')], ['goals', _('Targets')], ['flows', _('Material flows')], ['shortfalls', _('Shortages')],
  ['externalInputs', _('External inputs')], ['externalOutputs', _('External outputs')], ['diagnostics', _('Diagnostics')],
  ['assumptions', _('Assumptions and limits')], ['provenance', _('Recipe sources')], ['nodes', _('Upstream nodes')],
  ['project', _('Original plan')], ['native', _('Full upstream report')], ['record', _('Full analysis record')],
]
const number = (value) => typeof value === 'number' && Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const array = (value) => Array.isArray(value) ? value : []
const statusText = (value) => STATES[value] ?? value ?? _('Not assessed yet')
const tone = (value) => value === 'satisfied' ? 'good' : ['failed', 'invalid', 'rejected', 'infeasible', 'unmet'].includes(value) ? 'bad' : 'warn'
let generation = 0

function json(value) { return h('pre', { class: 'production-json', text: JSON.stringify(value, null, 2) }) }
function details(value, label = _('All raw fields')) {
  return h('details', {}, h('summary', { text: label }), json(value))
}
function machineRows(items) {
  if (!items.length) return empty(_('No machines on this page'), _('This is empty when the calculation failed, no node runs, or paging has reached the end.'))
  return h('div', { class: 'table-scroll' }, h('table', { class: 'production-table' },
    h('thead', {}, h('tr', {}, ...[_('Node / shared group'), _('Continuous load'), _('Machines to build'), _('Average EU/t'), _('All parameters')].map((text) => h('th', { text })))),
    h('tbody', {}, ...items.map((item) => {
      const row = object(item)
      return h('tr', {}, h('td', {}, h('code', { text: row.nodeId ?? '—' }), row.shared ? h('div', { class: 'muted', text: _('Shared machines, rounded to whole machines on their combined load') }) : null),
        h('td', { text: number(row.fractionalMachines) }), h('td', { text: number(row.buildMachines) }),
        h('td', { text: number(row.averageEuT ?? row.euT) }), h('td', {}, details(item, _('Running power, steam and upstream fields'))))
    }))))
}
function energyRows(items) {
  const totals = items.find((item) => object(item).kind === 'totals')
  const machines = items.filter((item) => object(item).kind === 'machine')
  return h('div', {},
    totals ? h('p', { class: 'muted', text: _('Upstream total EU/t: {{total}} (in Build mode, the nameplate value); the actual average and the full-speed demand of whole machines are listed separately.', { total: number(totals.totalEuT) }) }) : null,
    machines.length ? h('div', { class: 'table-scroll' }, h('table', { class: 'production-table' },
      h('thead', {}, h('tr', {}, ...[_('Node'), _('Average EU/t'), _('Full-speed EU/t'), _('Avg. steam mB/s'), _('Full-speed steam mB/s'), _('Upstream parameters')].map((text) => h('th', { text })))),
      h('tbody', {}, ...machines.map((item) => {
        const row = object(item), energy = object(row.energy)
        return h('tr', {}, h('td', {}, h('code', { text: row.nodeId })),
          h('td', { text: number(energy.averageEuT) }), h('td', { text: number(energy.buildPeakEuT) }),
          h('td', { text: number(energy.averageSteamMbPerSecond) }), h('td', { text: number(energy.buildPeakSteamMbPerSecond) }),
          h('td', {}, details(item, _('Voltage, amperage and machine type conditions'))))
      })))) : empty(_('No machine power use on this page'), _('The full upstream parameters are still in the analysis record.')))
}
function entries(items, section) {
  if (section === 'machines') return machineRows(items)
  if (section === 'energy') return energyRows(items)
  if (!items.length) return empty(_('No entries on this page'), _('No entries does not mean the plan works; see the status, targets and diagnostics above.'))
  return h('div', { class: 'production-entries' }, ...items.map((item) => {
    const row = object(item)
    if (section === 'flows' && row.kind === 'edge') {
      const flow = object(row.data), resource = object(flow.resource)
      return h('article', { class: 'card production-entry' }, h('strong', { text: `${row.id} · ${resource.displayName ?? resource.resourceId ?? resource.key ?? _('Material')}` }),
        kv([[_('Flow rate'), `${number(flow.transferredPerSecond)} ${resource.kind === 'fluid' ? 'mB/s' : 'item/s'}`], [_('Limit'), flow.constraint ?? '—']]), details(item))
    }
    if ('path' in row) return h('div', { class: 'production-entry' }, h('code', { text: row.path || '/' }), json(row.value))
    return h('div', { class: 'production-entry' }, typeof item === 'string' ? h('p', { text: item }) : json(item))
  }))
}
function pagination(data, load) {
  return h('div', { class: 'production-pagination' },
    button(_('Previous'), { class: 'small', disabled: data.offset <= 0 }, () => load(Math.max(0, data.offset - data.limit))),
    h('span', { class: 'muted', text: _('{{first}}–{{last}} of {{total}}', { first: data.total ? data.offset + 1 : 0, last: data.offset + data.items.length, total: data.total }) }),
    button(_('Next'), { class: 'small', disabled: !data.more }, () => load(data.nextOffset)))
}

export function showProduction(el, selectedId) {
  const own = ++generation
  let listRequest = 0, detailRequest = 0
  const listing = h('div'), report = h('div', { class: 'production-report' })
  const current = () => own === generation && el.isConnected
  put(el,
    h('div', { class: 'section-head' }, h('h2', { text: _('Production planning') }), button(_('Refresh'), { class: 'small' }, () => showProduction(el, selectedId))),
    h('p', { class: 'muted', text: _('The analyses she left after building the graph, calculating and revising on her own; you do not have to draw anything first. The upstream English plans and results are kept as they are. These are static predictions, not construction drawings, and they do not prove that the machines, stock, power or piping on site are already enough.') }),
    h('div', { class: `production-layout${selectedId ? ' has-selected' : ''}` }, listing, report))
  if (!selectedId) put(report, empty(_('Choose an analysis'), _('You can have her compare different recipes, machine types, output targets and resource constraints. Each calculation saves a new record and never overwrites earlier plans.')))

  async function loadList(offset = 0) {
    const ticket = ++listRequest
    put(listing, h('p', { class: 'muted', text: _('Loading the list of analyses…') }))
    try {
      const data = await api('GET', `/production?offset=${offset}&limit=15`)
      if (!current() || ticket !== listRequest) return
      put(listing, ...data.items.map((item) => {
        const status = item.status ?? object(item.explanation).status ?? item.outcome
        return h('a', { class: `card production-link${selectedId === item.id ? ' selected' : ''}`, href: `#knowledge/production:${encodeURIComponent(item.id)}` },
          h('strong', { text: item.namePreview ?? item.id }), item.namePreviewTruncated ? h('small', { class: 'muted', text: _('Name preview; the full name is in the original plan') }) : null,
          h('div', {}, badge(statusText(status), tone(status))), h('small', { class: 'muted', text: dateTime(item.createdAt) }),
          item.parentId ? h('small', { class: 'muted', text: _('Based on {{parent}}', { parent: item.parentId }) }) : null)
      }), data.items.length ? pagination(data, loadList) : empty(_('No production analyses yet'), _('She can build the graph and calculate straight from the local recipes; she needs neither the game client nor a plan imported by the owner.')))
    } catch (error) {
      if (current() && ticket === listRequest && error.status !== 401) put(listing, loadError(_('Could not load the list of analyses: {{message}}', { message: error.message }), () => loadList(offset)))
    }
  }

  async function loadReport(section = 'machines', offset = 0) {
    const ticket = ++detailRequest
    put(report, h('p', { class: 'muted', text: _('Loading the analysis…') }))
    try {
      const data = await api('GET', `/production/record?id=${encodeURIComponent(selectedId)}&section=${encodeURIComponent(section)}&offset=${offset}&limit=25`)
      if (!current() || ticket !== detailRequest) return
      const summary = data.summary
      const select = h('select', { 'aria-label': _('Analysis section'), onchange: (event) => loadReport(event.target.value, 0) },
        ...SECTIONS.map(([value, text]) => h('option', { value, text, selected: value === section })))
      const incomplete = array(summary.unmetGoals).length + array(summary.shortfalls).length
      const forced = array(summary.forcedFlows).length
      put(report,
        h('div', { class: 'section-head' }, h('h3', { text: _('Static analysis') }), badge(statusText(summary.status), tone(summary.status))),
        h('p', { class: 'muted', text: `${summary.id} · ${dateTime(summary.createdAt)}` }),
        kv([[_('Unmet targets / shortage records'), String(incomplete)], [_('Forced supply / discharge outside the graph'), String(forced)],
          [_('External input records'), String(array(summary.externalInputs).length)], [_('Average EU/t'), number(summary.averageEuT)],
          [_('Full-speed EU/t of whole machines'), number(summary.buildPeakEuT)],
          [_('Average steam mB/s'), number(summary.averageSteamMbPerSecond)], [_('Full-speed steam mB/s of whole machines'), number(summary.buildPeakSteamMbPerSecond)],
          [_('Diagnostic records'), String(array(summary.issues).length)], [_('Assumptions / limits'), String(array(summary.assumptions).length)]]),
        forced ? h('p', { class: 'production-warning', text: _('The upstream solver used supply or discharge from outside the graph. Reaching the target numbers does not mean the supply and the byproducts are taken care of; see the external inputs, shortages and diagnostics.') }) : null,
        summary.error ? h('p', { class: 'production-warning', text: `${summary.error.code}: ${summary.error.message}` }) : null,
        h('p', { class: 'muted', text: _("Items are in item/s and fluids in mB/s (1 GT L = 1 mB). Average power use is not the supply capacity whole machines need to run; for steam, running power and machine type conditions, see the machines' full parameters. The different upstream views of external flows must not be added together.") }),
        h('div', { class: 'production-actions' }, select,
          h('a', { class: 'button small', href: `/api/production/export?id=${encodeURIComponent(selectedId)}`, text: _('Download the full analysis JSON') }),
          h('a', { class: 'button small', href: `/api/production/export?id=${encodeURIComponent(selectedId)}&format=project`, text: _('Download the original plan JSON') })),
        entries(data.items, section), pagination(data, (next) => loadReport(section, next)))
    } catch (error) {
      if (current() && ticket === detailRequest && error.status !== 401) put(report, loadError(_('Could not load the analysis: {{message}}', { message: error.message }), () => loadReport(section, offset)))
    }
  }
  void loadList()
  if (selectedId) void loadReport()
}
