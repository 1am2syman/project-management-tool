import { appState } from './appstate.js';
import { diagnostics } from './diagnosticlog.js';
import { criticalPathFields, validCriticalPath } from './criticalpath.js';
import { cleanRem, cleanVersions, isEmail, LINK_TYPES, LOG_KINDS, LOG_TYPES, MAX_VERSIONS, VERSION_TYPE_IDS } from './model.js';
import { importCauses, usedCauses } from './delays.js';
import { loadCauses, saveCauses } from './causes.js';
import { createFileBindings } from './filebindings.js';
import { openLocalFiles } from './localfiles.js';
import { calendarError, WorkingCalendar } from './calendar.js';

export const PROJECT_FILE_EXTENSION = '.plan';
export const MAX_PROJECT_FILE_BYTES = 64 * 1024 * 1024;
const FORMAT = 'plan-project', VERSION = 6;
const TYPES = [{ description: 'Plan project', accept: { 'application/json': [PROJECT_FILE_EXTENSION] } }];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const text = (v, max) => typeof v === 'string' && v.length <= max;
const invalid = (detail) => { throw new Error(`Invalid Plan project: ${detail}`); };

function validateAgreed(t, fileVersion, summary) {
  if (t.agr == null && t.inc == null) return;
  if (fileVersion < 6) invalid(`task ${t.id} has agreed dates, which require file version 6.`);
  if (summary) invalid(`task ${t.id} is a summary and cannot have agreed dates.`);
  if (t.agr != null && (!object(t.agr) || !['s', 'f', 'o'].every((k) => integer(t.agr[k], -99999999, 99999999)) || (t.ms && t.agr.s !== t.agr.f) || (t.inc != null))) invalid(`task ${t.id} has invalid agreed dates.`);
  if (t.inc != null && t.inc !== true) invalid(`task ${t.id} has an invalid inclusion flag.`);
}

function validateLog(d, fileVersion, where, causeIds) {
  if (d.log == null && d.nextLog == null && d.baselined == null && d.agreedOrig == null) return;
  if (fileVersion < 6) invalid(`${where}the change log requires file version 6.`);
  if (d.baselined != null && d.baselined !== true) invalid(`${where}the baseline flag is invalid.`);
  if (d.agreedOrig != null) {
    if (d.baselined !== true || !object(d.agreedOrig) || (d.agreedOrig.end != null && !integer(d.agreedOrig.end, -99999999, 99999999))) invalid(`${where}the original agreed dates are invalid.`);
    if (d.agreedOrig.sums != null && (!object(d.agreedOrig.sums) || !Object.entries(d.agreedOrig.sums).every(([k, v]) => /^[1-9]\d{0,15}$/.test(k) && integer(v, -99999999, 99999999)))) invalid(`${where}the original agreed summary dates are invalid.`);
  }
  const log = d.log ?? [], ids = new Set();
  if (!Array.isArray(log) || log.length > 20000) invalid(`${where}the change log must be a list of at most 20,000 entries.`);
  for (const e of log) {
    if (!object(e) || !integer(e.id, 1) || ids.has(e.id) || !LOG_TYPES.includes(e.type) || !integer(e.taskId, 0) || !text(e.taskName, 200) || !Number.isFinite(e.at) || !integer(e.days, -99999999, 99999999)) invalid(`${where}a change log entry is invalid.`);
    if (e.op != null && !['start', 'finish'].includes(e.op)) invalid(`${where}a change log entry has an invalid operation.`);
    if (e.via != null && e.via !== 'link') invalid(`${where}a change log entry has an invalid origin.`);
    if (e.kind != null && !LOG_KINDS.includes(e.kind)) invalid(`${where}a change log entry has an invalid kind.`);
    for (const k of ['party', 'reason', 'approvedBy', 'note', 'source']) if (e[k] != null && !text(e[k], 500)) invalid(`${where}a change log entry has invalid text.`);
    if (e.eff != null && (!object(e.eff) || !Object.entries(e.eff).every(([k, v]) => (k === 'end' || /^[1-9]\d{0,15}$/.test(k)) && integer(v, -99999999, 99999999)))) invalid(`${where}a change log entry has invalid agreed-date effects.`);
    if (e.slip != null && (!object(e.slip) || !Object.entries(e.slip).every(([k, v]) => (k === 'end' || /^[1-9]\d{0,15}$/.test(k)) && integer(v, -99999999, 99999999)))) invalid(`${where}a change log entry has invalid revision spill-over.`);
    if (e.cause != null && (typeof e.cause !== 'string' || !causeIds.has(e.cause))) invalid(`${where}a change log entry names a cause the file does not define.`);
    ids.add(e.id);
  }
  if (!integer(d.nextLog, Math.max(0, ...ids) + 1)) invalid(`${where}the next change log number is invalid.`);
}

// The delay causes a file uses, so its log reads the same on any machine.
function validateCauses(list, fileVersion) {
  if (list == null) return new Set();
  if (fileVersion < 6) invalid('delay causes require file version 6.');
  if (!Array.isArray(list) || list.length > 200) invalid('delay causes must be a list of at most 200.');
  const ids = new Set();
  for (const c of list) {
    if (!object(c) || typeof c.id !== 'string' || !c.id || !text(c.id, 20) || ids.has(c.id) || !text(c.name, 60) || !c.name.trim()) invalid('a delay cause is invalid.');
    ids.add(c.id);
  }
  return ids;
}

function validateTasks(tasks, fileVersion = VERSION) {
  const ids = new Set(); let previousLevel = -1, maxId = 0;
  for (const t of tasks) {
    if (!object(t) || !integer(t.id, 1) || ids.has(t.id)) invalid('task IDs must be unique positive integers.');
    if (!text(t.name, 200) || !t.name.trim() || !text(t.owner, 80) || !text(t.email, 254) || (t.email && !isEmail(t.email))) invalid(`task ${t.id} has invalid text or email fields.`);
    if (!integer(t.level, 0, previousLevel + 1)) invalid(`task ${t.id} has an invalid hierarchy level.`);
    // Stay inside JavaScript's representable date range, including the exclusive finish date.
    if (!integer(t.start, -99999999, 99999999) || typeof t.ms !== 'boolean' || !integer(t.dur, t.ms ? 0 : 1, 99999999) || (t.ms && t.dur !== 0) || Math.abs(t.start + t.dur) > 99999999) invalid(`task ${t.id} has an invalid date or duration.`);
    if (t.scheduling != null && !['auto', 'manual', 'anchor'].includes(t.scheduling)) invalid(`task ${t.id} has invalid scheduling mode.`);
    if (!integer(t.progress, 0, 100) || typeof t.noRem !== 'boolean') invalid(`task ${t.id} has invalid progress or reminder settings.`);
    if (t.actualStart != null && !integer(t.actualStart, -99999999, 99999999)) invalid(`task ${t.id} has an invalid actual start date.`);
    if (t.actualEnd != null && (t.ms || !integer(t.actualEnd, -99999999, 99999999) || (t.actualStart != null && t.actualEnd < t.actualStart))) invalid(`task ${t.id} has an invalid actual finish date.`);
    if (t.notes != null && !text(t.notes, 2000)) invalid(`task ${t.id} has invalid notes.`);
    ids.add(t.id); maxId = Math.max(maxId, t.id); previousLevel = t.level;
  }
  const summaries = new Set(tasks.filter((t, i) => tasks[i + 1]?.level > t.level).map((t) => t.id));
  for (const t of tasks) {
    validateAgreed(t, fileVersion, summaries.has(t.id));
    if (summaries.has(t.id) && (t.actualStart != null || t.actualEnd != null)) invalid(`task ${t.id} is a summary and cannot have actual dates.`);
  }
  return { ids, maxId, summaries };
}

function validateLinks(links, ids, summaries) {
  const linkIds = new Set(), outgoing = new Map(), indegree = new Map([...ids].map((id) => [id, 0])); let maxLink = 0;
  for (const l of links) {
    if (!object(l) || typeof l.id !== 'string' || !/^l[1-9]\d*$/.test(l.id) || !integer(Number(l.id.slice(1)), 1) || linkIds.has(l.id)) invalid('relationship IDs must be unique.');
    if (!ids.has(l.from) || !ids.has(l.to) || l.from === l.to || summaries.has(l.from) || summaries.has(l.to) || !LINK_TYPES.includes(l.type) || !integer(l.lag, -99999999, 99999999)) invalid(`relationship ${l.id} has invalid endpoints, type or lag.`);
    linkIds.add(l.id); maxLink = Math.max(maxLink, Number(l.id.slice(1)));
    if (!outgoing.has(l.from)) outgoing.set(l.from, []);
    outgoing.get(l.from).push(l.to); indegree.set(l.to, indegree.get(l.to) + 1);
  }
  const queue = [...ids].filter((id) => indegree.get(id) === 0);
  for (let i = 0; i < queue.length; i++) for (const to of outgoing.get(queue[i]) || []) {
    indegree.set(to, indegree.get(to) - 1);
    if (indegree.get(to) === 0) queue.push(to);
  }
  if (queue.length !== ids.size) invalid('relationships contain a dependency cycle.');
  return maxLink;
}

function validateReminders(r) {
  if (!object(r) || typeof r.on !== 'boolean' || typeof r.auto !== 'boolean' || typeof r.overdue !== 'boolean') invalid('reminder switches are invalid.');
  if (!['task', 'person', 'project'].includes(r.mode) || !integer(r.hour, 0, 23)) invalid('reminder mode or send hour is invalid.');
  if (!Array.isArray(r.offsets) || r.offsets.length > 8 || r.offsets.some((n) => !integer(n, 0, 60))) invalid('reminder lead times are invalid.');
  if (!text(r.subject, 200) || !text(r.body, 4000)) invalid('reminder message is invalid.');
  if (!Array.isArray(r.muted) || r.muted.length > 500 || r.muted.some((email) => !isEmail(email))) invalid('muted reminder addresses are invalid.');
}

// Tasks, relationships and calendar of the live plan or of a saved version.
function validatePlan(d, fileVersion, where = '', causeIds = new Set()) {
  if (!object(d) || !Array.isArray(d.tasks) || !Array.isArray(d.links)) invalid(`${where}tasks or relationships are missing.`);
  const { ids, maxId, summaries } = validateTasks(d.tasks, fileVersion);
  validateLog(d, fileVersion, where, causeIds);
  for (const t of d.tasks) if (t.calendar != null) {
    if (fileVersion < 5) invalid(`${where}task calendars require file version 5.`);
    const reason = calendarError(t.calendar);
    if (reason || summaries.has(t.id)) invalid(`${where}task ${t.id} calendar: ${reason || 'summary rows cannot have calendars'}.`);
  }
  if (fileVersion < 3 && d.tasks.some((t) => t.scheduling != null)) invalid('explicit scheduling modes require file version 3.');
  if (fileVersion >= 2 || d.calendar != null) {
    const reason = calendarError(d.calendar); if (reason) invalid(`${where}calendar: ${reason}.`);
    if (fileVersion === 1 && (d.calendar.workdays.length !== 7 || d.calendar.holidays.length)) invalid('a working calendar requires file version 2.');
    const work = new WorkingCalendar(d.calendar);
    if (d.tasks.some((t) => Math.abs((t.calendar ? new WorkingCalendar(t.calendar) : work).finish(t.start, t.dur)) > 99999999)) invalid(`${where}a task finish is outside the supported date range.`);
  }
  const maxLink = validateLinks(d.links, ids, summaries);
  if (!integer(d.nextId, maxId + 1) || !integer(d.nextLink, maxLink + 1)) invalid(`${where}the next task or relationship ID is invalid.`);
  return ids;
}

function validateVersions(list, nextVersion, fileVersion, causeIds) {
  if (!Array.isArray(list) || list.length > MAX_VERSIONS) invalid(`saved versions must be a list of at most ${MAX_VERSIONS}.`);
  const numbers = new Set();
  for (const v of list) {
    if (!object(v) || !integer(v.n, 1) || numbers.has(v.n)) invalid('saved version numbers must be unique positive integers.');
    const where = `version ${v.n}: `;
    if (!text(v.name, 80) || !v.name.trim() || !text(v.note, 1000) || !text(v.by, 120)) invalid(`${where}name, note or author is invalid.`);
    if (typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at)) || typeof v.auto !== 'boolean' || !(v.target === null || integer(v.target, 1))) invalid(`${where}date, scheduling or critical-path target is invalid.`);
    if (v.type != null && (fileVersion < 6 || !VERSION_TYPE_IDS.includes(v.type))) invalid(`${where}the version type is invalid.`);
    if (v.criticalPath != null && !validCriticalPath(v.criticalPath)) invalid(`${where}critical-path method or threshold is invalid.`);
    validatePlan(v.plan, fileVersion, where, causeIds);
    numbers.add(v.n);
  }
  if (!integer(nextVersion, Math.max(0, ...numbers) + 1)) invalid('the next version number is invalid.');
}

// Validate before the model's forgiving storage sanitizer can discard or repair file contents.
function validateDocument(doc) {
  if (!object(doc) || doc.format !== FORMAT) invalid('choose a .plan file saved by Plan.');
  if (![1, 2, 3, 4, 5, VERSION].includes(doc.version)) invalid(`file version ${doc.version} is not supported. Update Plan to open this file.`);
  const p = doc.project, prefs = doc.preferences;
  if (!object(p) || !text(p.name, 60) || !p.name.trim()) invalid('the project name is missing or too long.');
  if (!object(prefs) || typeof prefs.auto !== 'boolean' || typeof prefs.critical !== 'boolean') invalid('scheduling preferences are missing.');
  if (prefs.criticalPath != null && !validCriticalPath(prefs.criticalPath)) invalid('critical-path method or threshold is invalid.');
  const d = p.data;
  if (!object(d) || !Array.isArray(d.tasks) || !Array.isArray(d.links) || !Array.isArray(d.collapsed)) invalid('tasks, relationships or collapsed groups are missing.');
  const causeIds = validateCauses(p.causes, doc.version);
  const ids = validatePlan(d, doc.version, '', causeIds);
  if (d.stars != null) {
    if (doc.version < 6) invalid('key milestones require file version 6.');
    if (!Array.isArray(d.stars) || new Set(d.stars).size !== d.stars.length || d.stars.some((id) => !ids.has(id))) invalid('key milestones refer to missing or repeated tasks.');
  }
  if (d.collapsed.some((id) => !ids.has(id)) || new Set(d.collapsed).size !== d.collapsed.length) invalid('collapsed groups refer to missing or repeated tasks.');
  validateReminders(p.rem);
  if (p.versions !== undefined || p.nextVersion !== undefined) {
    if (doc.version < 4) invalid('saved versions require file version 4.');
    validateVersions(p.versions, p.nextVersion, doc.version, causeIds);
  }
  return doc;
}

// Plans carry reminder opt-outs as explicit booleans; newly inserted tasks acquire theirs on the next model load.
function portablePlan(data) {
  delete data.collapsed; delete data.stars;
  for (const task of data.tasks) task.noRem = !!task.noRem;
  return data;
}

export function encodeProjectFile(store, { candidate, sheetId } = {}) {
  // Presentation reads can display a decision/drag draft. Ordinary file output
  // reads the acknowledged workbook; staged output is always explicit below.
  if (!candidate && store.commitsEnabled) {
    candidate = store.savedState(); sheetId ??= store.wb.active;
  }
  // A failed attempt is immutable saved-state data. Build only the portable view;
  // constructing a Store here could read settings or run scheduling side effects.
  if (candidate) {
    const sheet = candidate.workbook.sheets.find(s => s.id === (sheetId || candidate.workbook.active));
    if (!sheet) throw new Error('The staged project is no longer available.');
    const view = { sheet: () => sheet, serialize: () => JSON.stringify(sheet.data), versions: () => sheet.versions || [],
      auto: candidate.preferences.auto, critical: candidate.preferences.critical };
    return appState.withContext(candidate.browser || {}, () => encodeProjectFile(view));
  }
  const sheet = store.sheet();
  // While a saved version is on screen, the loaded tasks are that version; the file holds the live plan.
  const data = JSON.parse(store.preview ? JSON.stringify(sheet.data) : store.serialize());
  for (const task of data.tasks) task.noRem = !!task.noRem;
  data.collapsed ??= [];
  const versions = store.versions(), calendar = data.calendar || { workdays: [0, 1, 2, 3, 4, 5, 6], holidays: [] };
  let version = calendar.workdays.length === 7 && !calendar.holidays.length ? 1 : 2;
  if (data.tasks.some((t) => t.scheduling)) version = 3;
  if (versions.length) version = 4;
  if (data.tasks.some((t) => t.calendar) || versions.some((v) => JSON.parse(v.data).tasks.some((t) => t.calendar))) version = 5;
  const project = { name: sheet.name, data, rem: cleanRem(sheet.rem) };
  const logs = [data.log || [], ...versions.map((v) => JSON.parse(v.data).log || [])].flat();
  const delayData = (d) => d.log?.length || d.baselined || d.stars?.length || d.tasks.some((t) => t.agr || t.inc);
  if (delayData(data) || versions.some((v) => v.type || delayData(JSON.parse(v.data)))) {
    version = VERSION;
    const used = usedCauses(loadCauses(), logs);
    if (used.length) project.causes = used;
  }
  if (versions.length) {
    project.versions = versions.map((v) => ({ n: v.n, name: v.name, note: v.note, at: new Date(v.at || 0).toISOString(), by: v.by, auto: v.auto, target: v.target, ...criticalPathFields(v.criticalPath), ...(v.type ? { type: v.type } : {}), plan: portablePlan(JSON.parse(v.data)) }));
    project.nextVersion = Math.max(sheet.nextVersion || 1, versions.at(-1).n + 1);
  }
  const doc = validateDocument({
    format: FORMAT, version, project,
    preferences: { auto: sheet.readOnly ? false : store.auto, critical: store.critical, ...criticalPathFields(sheet.criticalPath) },
  });
  const contents = JSON.stringify(doc, null, 2) + '\n';
  if (new TextEncoder().encode(contents).length > MAX_PROJECT_FILE_BYTES) throw new Error('Plan project files must be 64 MB or smaller.');
  return contents;
}

export function parseProjectFile(contents) {
  if (typeof contents !== 'string' || new TextEncoder().encode(contents).length > MAX_PROJECT_FILE_BYTES) throw new Error('Plan project files must be 64 MB or smaller.');
  let doc;
  try { doc = JSON.parse(contents.replace(/^\uFEFF/, '')); } catch { invalid('the file is not valid JSON or is incomplete.'); }
  validateDocument(doc);
  // Explicitly select portable fields; live sharing, mailbox IDs and credentials never transfer.
  return {
    name: doc.project.name, data: doc.project.data,
    rem: { ...cleanRem(doc.project.rem), on: false, auto: false },
    preferences: { auto: doc.preferences.auto, critical: doc.preferences.critical, ...criticalPathFields(doc.preferences.criticalPath) },
    versions: cleanVersions((doc.project.versions || []).map((v) => ({ ...v, at: Date.parse(v.at), data: JSON.stringify(v.plan) }))),
    nextVersion: doc.project.nextVersion, causes: doc.project.causes || [],
  };
}

// Causes in a file map onto the app's list by name; unknown ones are added (retired, so they stay out of the picker) and the logs are renumbered.
function adoptCauses(project) {
  const file = project.causes;
  if (!file.length) return;
  const causes = loadCauses(), before = causes.list.length;
  project.data.log = importCauses(causes, file, project.data.log || []);
  project.versions = project.versions.map((v) => { const d = JSON.parse(v.data); if (d.log) d.log = importCauses(causes, file, d.log); return { ...v, data: JSON.stringify(d) }; });
  if (causes.list.length !== before) saveCauses(causes);
}

const mutate = (store, fn) => store.commit ? store.commit(fn) : fn(store);

export function openProjectFile(store, contents, options = {}) {
  const validation = diagnostics.begin('file.open.validate');
  let project;
  try { project = parseProjectFile(contents); validation.end({ taskCount: project.data.tasks.length, linkCount: project.data.links.length }); }
  catch (error) { validation.fail(error); throw error; }
  if (store.stale) throw new Error('Reload this window before opening a project; the app changed in another window.');
  const apply = diagnostics.begin('file.open.apply');
  try {
    const result = mutate(store, draft => {
      // Scheduling, imported causes and the binding belong to the same candidate.
      draft.auto = project.preferences.auto; draft.critical = project.preferences.critical;
      if (!draft.critical) draft.criticalOnly = false;
      adoptCauses(project);
      const extra = { rem: project.rem, ...criticalPathFields(project.preferences.criticalPath), ...(options.fileToken ? { fileToken: options.fileToken } : {}), ...(project.versions.length ? { versions: project.versions, nextVersion: project.nextVersion } : {}) };
      return draft.addSheet(project.data, project.name, extra);
    });
    const accepted = id => { apply.end({ taskCount: project.data.tasks.length, linkCount: project.data.links.length }); return id; };
    if (result?.then) return result.then(accepted, error => { apply.fail(error); throw error; });
    return accepted(result);
  } catch (error) { apply.fail(error); throw error; }
}

export function projectFileName(name) {
  let base = String(name).replace(/\.plan$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 100) || 'Project';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = `_${base}`;
  return base + PROJECT_FILE_EXTENSION;
}

export function createProjectFiles(ctx, browser = window) {
  const { store } = ctx, doc = browser.document;
  const openButton = doc.querySelector('#openprojectbtn'), saveButton = doc.querySelector('#saveprojectbtn');
  const normalSave = doc.querySelector('#savefilebtn'), copyButton = doc.querySelector('#downloadcopybtn'), bindings = createFileBindings(browser);
  // Capability errors remain errors: falling back after an uncertain native request
  // could cause a second picker or write.
  let backendPromise;
  const localBackend = () => {
    if (!ctx.storage) return Promise.resolve(null);
    if (!backendPromise) backendPromise = openLocalFiles(browser).catch(error => { backendPromise = null; throw error; });
    return backendPromise;
  };
  let busy = false;
  const newToken = () => browser.crypto?.randomUUID?.() || `file-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const bind = (sheetId, token) => mutate(store, draft => {
    const sheet = draft.sheet(sheetId);
    if (!sheet) throw new Error('The project no longer exists.');
    if (token) sheet.fileToken = token; else delete sheet.fileToken;
    draft.save();
  });
  async function connect(sheetId, handle, contents) {
    const token = store.sheet(sheetId)?.fileToken || newToken();
    await bindings.write(token, { handle, contents });
    await bind(sheetId, token); void paintSave();
  }
  const paintControls = () => {
    const disabled = !!(busy || store.pending || store.suspended || store.locked);
    openButton.disabled = disabled; saveButton.disabled = disabled;
    if (normalSave) normalSave.disabled = disabled;
    if (copyButton) copyButton.disabled = false;
  };
  const lock = value => { busy = value; paintControls(); };
  const report = (action, e) => {
    diagnostics.record(`file.${action}.failure`, { error: e, cancelledOrAborted: e?.name === 'AbortError' }, e?.name === 'AbortError' ? 'warn' : 'error');
    if (e?.name !== 'AbortError') ctx.toast(`Could not ${action} project: ${e.message || e}. Use Download copy to keep a portable copy.`);
  };
  const localError = result => ({
    busy: 'Another file chooser is already open.',
    not_found: 'The selected file no longer exists.', invalid_utf8: 'The selected file is not valid UTF-8.',
    too_large: 'Plan project files must be 64 MB or smaller.', external_change: 'The file changed outside Plan.',
    chooser_interrupted: 'The file chooser was interrupted when the server stopped.',
    not_committed: 'The previous write did not complete.',
    file_in_use: 'The file is open in another program. Close it and try again.',
    permission_denied: 'Cannot access this file. It may be read-only or open in another program. Close it there, check permissions, or use Save As.',
  }[result.error] || 'The local file operation could not be completed.');
  const canOpen = () => {
    if (store.locked) { ctx.toast('This tab is read-only. Use Download copy to keep a portable copy.'); return false; }
    if (!store.stale && !store.pending && !store.suspended) return true;
    if (store.pending || store.suspended) { ctx.toast('The workspace has an unconfirmed action. Use Download copy or resolve the storage error before opening a project.'); return false; }
    diagnostics.record('file.open.blocked', { reason: 'stale-window' }, 'warn');
    ctx.toast('Reload this window before opening a project; the app changed in another window.'); return false;
  };

  async function loadFile(file, handle) {
    diagnostics.record('file.open.selected', { bytes: file.size, mimeType: file.type || '', extension: /\.plan$/i.test(file.name || '') ? '.plan' : 'other' });
    if (file.size > MAX_PROJECT_FILE_BYTES) throw new Error('Plan project files must be 64 MB or smaller.');
    const contents = await diagnostics.trace('file.open.readText', () => file.text());
    const token = handle ? newToken() : null;
    if (handle) await diagnostics.trace('file.open.connect', () => bindings.write(token, { handle, contents }));
    const id = await openProjectFile(store, contents, { fileToken: token });
    ctx.toast(`Opened “${store.sheet(id).name}”`);
    return { id, contents };
  }

  function fallbackOpen() {
    return new Promise((resolve, reject) => {
      const input = doc.createElement('input'); input.type = 'file'; input.accept = PROJECT_FILE_EXTENSION; input.hidden = true;
      const finish = (file) => { input.remove(); resolve(file); };
      input.addEventListener('change', () => finish(input.files?.[0] || null), { once: true });
      input.addEventListener('cancel', () => finish(null), { once: true });
      doc.body.appendChild(input);
      try { input.click(); } catch (e) { input.remove(); reject(e); }
    });
  }

  // A terminal rejection wrote no bytes: release the selection so a new Open or Save can start.
  async function settleRejected(native, id, result, message) {
    if (['conflict', 'failed', 'cancelled', 'released'].includes(result.stage)) {
      try { await native.release(id); } catch { /* terminal stages need no release */ }
      native.clear();
      throw new Error(localError(result));
    }
    throw new Error(message);
  }

  // A terminal attach rejection keeps the imported or saved contents but drops the unconfirmed binding,
  // so the project does not claim a connection it does not have.
  const dropUnconfirmed = sheetId => bind(sheetId, null);

  // A refused commit or attach can be this window's own action, which moves the workspace revision between
  // the barrier and the server check. Such a refusal retries on the newest revision. The retry count is bounded,
  // so a continuous typist cannot loop forever.
  const OWN_REVISION_RETRIES = 2;

  // Who moved the revision a refusal names? 'own' when this window wrote it, 'outside' when another window did,
  // 'unknown' when the server cannot be asked.
  async function revisionOrigin() {
    const current = await ctx.storage.currentRevision().catch(() => null);
    if (current === null) return 'unknown';
    return (await ctx.storage.ownsRevision(current)) ? 'own' : 'outside';
  }

  // A definitive refusal wrote no bytes: release the selection so a new Open or Save can start.
  // If release fails, the pending selection stays so the next Open or Save can release it.
  async function releaseRefused(native, id) {
    try { await native.release(id); native.clear(); }
    catch { /* keep the pending selection for recovery */ }
  }

  // Commits the staged snapshot. Only a 409 is a definitive refusal; any other failure keeps the selection for
  // recovery because the write may have happened. A revision-only refusal caused by this window's own action
  // retries the same selection on the newest barrier revision. Any other refusal releases the selection.
  async function commitFile(native, id, revision, { retryOwn = true } = {}) {
    let current = revision;
    for (let attempt = 0; ; attempt += 1) {
      try { return await native.write(id, current); }
      catch (error) {
        if (error.status !== 409) throw error;
        const origin = error.reason === 'revision' && retryOwn ? await revisionOrigin() : 'unchecked';
        if (origin === 'own' && attempt < OWN_REVISION_RETRIES) {
          try { current = await ctx.storage.barrier(); continue; }
          catch (barrierError) { await releaseRefused(native, id); throw barrierError; }
        }
        if (origin === 'outside') ctx.storage.markStale();
        await releaseRefused(native, id);
        throw new Error(origin === 'own' ? 'The project kept changing while it was being saved. Try saving again.'
          : origin === 'outside' ? 'The project changed in another window. Reload before saving, or use Save As.'
          : 'The project or file changed before saving. Reload before saving, or use Save As.');
      }
    }
  }

  // Attaches a sheet to a written or opened file. A revision-only refusal from this window's own action retries
  // on the newest revision. A final refusal is rethrown: the caller decides what it means for the connection.
  async function attachFile(native, id, sheetId, revision) {
    let current = revision;
    for (let attempt = 0; ; attempt += 1) {
      try { return await native.attach(id, sheetId, current); }
      catch (error) {
        const origin = error.status === 409 && error.reason === 'revision' ? await revisionOrigin() : 'unchecked';
        if (origin === 'own' && attempt < OWN_REVISION_RETRIES) { current = await ctx.storage.barrier(); continue; }
        if (origin === 'outside') ctx.storage.markStale();
        throw error;
      }
    }
  }

  async function recoverPending(native) {
    const pending = native.pending();
    if (!pending) return;
    let result;
    try { result = await native.wait(pending.id); }
    catch (error) {
      if (error.status !== 404) throw error;
      if (pending.phase !== 'starting' || !pending.start) {
        native.clear(); ctx.toast('The previous file operation is no longer available. Please try again.'); return;
      }
      await native.resumeStart(pending.start);
      result = await native.wait(pending.id);
    }
    if (result.stage === 'choosing' || result.stage === 'writing') throw new Error('A previous file operation is still in progress.');
    if (result.kind === 'open' && result.stage === 'succeeded') {
      native.clear(); ctx.toast('Confirmed the previous project connection'); return;
    }
    if (result.kind === 'open' && result.stage === 'ready') {
      let sheet = (pending.sheet && store.sheet(pending.sheet)) || store.wb.sheets.find(item => item.fileToken === result.token);
      if (!sheet) {
        const contents = await native.content(pending.id);
        let sheetId;
        try { sheetId = await openProjectFile(store, contents, { fileToken: result.token }); }
        catch (error) {
          if (!store.suspended) { try { await native.release(pending.id); native.clear(); } catch { /* retain recovery evidence */ } }
          throw error;
        }
        native.remember({ sheet: sheetId, phase: 'attaching' });
        sheet = store.sheet(sheetId);
      }
      if (sheet.fileToken !== result.token) await bind(sheet.id, result.token);
      const revision = await ctx.storage.barrier();
      try { await attachFile(native, pending.id, sheet.id, revision); }
      catch (error) {
        if (error.status !== 409 && error.status !== 404) throw error;
        await dropUnconfirmed(sheet.id); native.clear(); ctx.toast('Project opened, but its file connection could not be confirmed. Use Save As to reconnect.'); return;
      }
      native.clear(); ctx.toast(`Opened “${sheet.name}” · reminders are off`);
      return;
    }
    if (result.kind === 'save_as' && result.stage === 'succeeded' && pending.copyOnly) {
      native.clear(); ctx.toast('Confirmed the previous project copy was saved'); return;
    }
    if (result.kind === 'save_as' && result.stage === 'succeeded') {
      const sheet = pending.sheet && store.sheet(pending.sheet);
      if (!sheet) { native.clear(); ctx.toast('The file was saved, but its project no longer exists.'); return; }
      if (sheet.fileToken !== result.token) await bind(sheet.id, result.token);
      const revision = await ctx.storage.barrier();
      try { await attachFile(native, pending.id, sheet.id, revision); }
      catch (error) {
        if (error.status !== 409 && error.status !== 404) throw error;
        await dropUnconfirmed(sheet.id); native.clear(); ctx.toast('The file was saved, but its connection could not be confirmed. Use Save As to reconnect.'); return;
      }
      native.clear(); ctx.toast('Saved project file and restored its connection'); return;
    }
    if (result.stage === 'ready' && result.hasSnapshot) {
      const revision = pending.copyOnly ? await ctx.storage.currentRevision() : await ctx.storage.barrier();
      const committed = await commitFile(native, pending.id, revision, { retryOwn: !pending.copyOnly });
      if (committed.stage !== 'succeeded') await settleRejected(native, pending.id, committed, 'The previous project save could not be confirmed.');
      await recoverPending(native); return;
    }
    if (result.stage === 'ready') await native.release(pending.id);
    native.clear();
    if (result.stage === 'succeeded') ctx.toast('Confirmed the previous project save');
    else if (result.stage !== 'cancelled') ctx.toast('The previous file operation did not complete.');
  }

  async function open() {
    if (busy || !canOpen()) { diagnostics.record('file.open.ignored', { busy }); return; }
    const operation = diagnostics.begin('file.open');
    lock(true);
    try {
      await doc.activeElement?.blur();
      await store.whenIdle?.();
      if (ctx.storage) await ctx.storage.barrier();
      const native = await localBackend();
      if (native) {
        if (native.pending()) { await recoverPending(native); operation.end(); return; }
        const id = native.newId();
        let selected;
        try {
          await native.start({ id, kind: 'open' });
          selected = await native.wait(id);
          if (selected.stage === 'cancelled') { native.clear(); operation.end({ cancelled: true }); return; }
          if (selected.stage !== 'ready') throw new Error(localError(selected));
          const contents = await native.content(id);
          const sheetId = await openProjectFile(store, contents, { fileToken: selected.token });
          native.remember({ sheet: sheetId, phase: 'attaching' });
          const sheet = store.sheet(sheetId);
          const revision = await ctx.storage.barrier();
          try { await attachFile(native, id, sheetId, revision); }
          catch (error) {
            if (error.status === 409 || error.status === 404) {
              await dropUnconfirmed(sheet.id); native.clear(); ctx.toast('Project opened, but its file connection could not be confirmed. Use Save As to reconnect.');
              operation.end(); return;
            }
            ctx.toast('Project opened, but its file connection could not be confirmed. Use Save As to reconnect.'); throw error;
          }
          native.clear();
          ctx.toast(`Opened “${sheet.name}” · reminders are off`);
          operation.end({ cancelled: false }); return;
        } catch (error) {
          if (selected?.stage === 'ready' && !native.pending()?.sheet && !store.suspended) {
            try { await native.release(id); native.clear(); } catch { /* retain recovery evidence */ }
          }
          throw error;
        }
      }
      let file, handle;
      if (typeof browser.showOpenFilePicker === 'function') {
        [handle] = await diagnostics.trace('file.open.picker', () => browser.showOpenFilePicker({ id: 'plan-projects', types: TYPES, multiple: false }), { kind: 'native' });
        file = await diagnostics.trace('file.open.getFile', () => handle.getFile());
      } else file = await diagnostics.trace('file.open.picker', fallbackOpen, { kind: 'input' });
      if (file) await loadFile(file, handle);
      operation.end({ cancelled: !file });
    } catch (e) { operation.fail(e); report('open', e); }
    finally { lock(false); diagnostics.record('file.open.controlsUnlocked'); }
  }

  async function writeProject(asNew = false) {
    if (store.locked) { ctx.toast('This tab is read-only. Use Download copy to keep a portable copy.'); return; }
    if (busy) { diagnostics.record('file.save.ignored', { busy }); return; }
    const operation = diagnostics.begin('file.save', { asNew });
    lock(true); let writable = null, closing = false, fileWritten = false;
    try {
      // Blur may submit an asynchronous cell edit. Its acknowledgement and a
      // healthy workspace must precede both encoding and native initialization.
      await doc.activeElement?.blur();
      await store.whenIdle?.();
      if (ctx.storage) await ctx.storage.barrier();
      // Snapshot before awaiting the dialog: a later tab switch must not change what is saved.
      const encode = diagnostics.begin('file.save.encode');
      let contents;
      const sheet = store.sheet(), name = projectFileName(sheet.name);
      try { contents = encodeProjectFile(store); encode.end({ characters: contents.length }); }
      catch (error) { encode.fail(error); throw error; }
      const native = await localBackend();
      if (native) {
        if (native.pending()) { await recoverPending(native); operation.end(); return; }
        if (store.stale && !asNew) throw new Error('Use Save As to save a copy from this outdated window.');
        const exportingStale = store.stale && asNew;
        const revision = exportingStale ? await ctx.storage.currentRevision() : await ctx.storage.barrier();
        const sourceToken = sheet.fileToken || null;
        const connected = typeof sourceToken === 'string' && sourceToken.startsWith('local-') && await native.connected(sheet.id, sourceToken);
        if (sourceToken && !connected && !browser.sessionStorage.getItem('plan-file-reconnect-notice')) {
          browser.sessionStorage.setItem('plan-file-reconnect-notice', '1');
          ctx.toast('This project needs Open or Save As to reconnect its file.');
        }
        if (!asNew && connected && (store.stale || sheet.readOnly)) throw new Error('Use Save As to save a copy from this read-only or outdated window.');
        const id = native.newId();
        const kind = !asNew && connected ? 'save' : 'save_as';
        await native.start({ id, kind, sheet: sheet.id, token: sourceToken, revision, suggestedName: name, copyOnly: exportingStale });
        await native.stage(id, contents);
        const selected = await native.wait(id);
        if (selected.stage === 'cancelled') { native.clear(); operation.end({ cancelled: true }); return; }
        if (selected.stage !== 'ready') throw new Error(localError(selected));
        const currentRevision = exportingStale ? await ctx.storage.currentRevision() : await ctx.storage.barrier();
        if ((!exportingStale && store.stale) || (!asNew && connected && sheet.readOnly)) {
          await native.release(id); native.clear(); throw new Error('The project changed while selecting a file. Try again.');
        }
        const result = await commitFile(native, id, currentRevision, { retryOwn: !exportingStale });
        if (result.stage !== 'succeeded') await settleRejected(native, id, result, 'The project could not be saved. Check the selected file before trying again.');
        fileWritten = true;
        if (kind === 'save_as' && !exportingStale) {
          if (sheet.fileToken !== result.token) await bind(sheet.id, result.token);
          const attachedRevision = await ctx.storage.barrier();
          try { await attachFile(native, id, sheet.id, attachedRevision); }
          catch (error) {
            if (error.status !== 409 && error.status !== 404) throw error;
            await dropUnconfirmed(sheet.id); native.clear(); ctx.toast('The file was saved, but its connection could not be confirmed. Use Save As to reconnect.');
            operation.end(); return;
          }
        }
        native.clear(); ctx.toast('Saved project file'); operation.end(); return;
      }
      let record = !asNew && sheet.fileToken ? await bindings.read(sheet.fileToken) : null;
      // Stale/read-only windows may export a copy, but must not replace a connected file.
      if (record && (store.stale || sheet.readOnly)) throw new Error('Use Save As to save a copy from this read-only or outdated window.');
      if (record) {
        const { handle } = record;
        if (handle.queryPermission && await diagnostics.trace('file.save.queryPermission', () => handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
          if (!handle.requestPermission || await diagnostics.trace('file.save.requestPermission', () => handle.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('File access denied. Allow access or use Save As.');
        }
        const current = await diagnostics.trace('file.save.checkExternalChanges', async () => (await handle.getFile()).text());
        if (current !== record.contents && current !== record.pending) throw new Error('This file changed outside Plan. Open it to review the changes, or use Save As for a separate copy.');
      }
      if (record || typeof browser.showSaveFilePicker === 'function') {
        const handle = record?.handle || await diagnostics.trace('file.save.picker', () => browser.showSaveFilePicker({ id: 'plan-projects', suggestedName: name, types: TYPES }));
        // Remember the attempted snapshot if close loses its acknowledgement. Next Save first
        // reconciles the actual file with either the last confirmed or attempted contents.
        if (record) await bindings.write(sheet.fileToken, { ...record, pending: contents });
        if (record && (store.stale || sheet.readOnly)) throw new Error('The project changed in another window. Reload, or use Save As for a copy.');
        writable = await diagnostics.trace('file.save.createWritable', () => handle.createWritable());
        await diagnostics.trace('file.save.write', () => writable.write(contents)); closing = true;
        await diagnostics.trace('file.save.close', () => writable.close()); writable = null; fileWritten = true;
        await diagnostics.trace('file.save.connect', () => connect(sheet.id, handle, contents));
        ctx.toast(`Saved ${handle.name || name}`);
      } else {
        download(contents, name);
        ctx.toast(`Download started: ${name}. Check Downloads.`);
      }
      operation.end();
    } catch (e) {
      operation.fail(e);
      if (writable) { try { await writable.abort(); } catch { /* the browser may have already closed the stream */ } }
      if (fileWritten) ctx.toast(`The file was saved, but its connection could not be confirmed: ${e.message || e}. Use Download copy for a separate portable copy.`);
      else if (closing) ctx.toast('Could not confirm the project save. Check the selected file before trying again. Use Download copy for a separate portable copy.');
      else report('save', e);
    } finally { lock(false); diagnostics.record('file.save.controlsUnlocked'); }
  }

  // This rescue path never blurs an editor, awaits storage or touches native
  // state. It remains usable even while a normal file operation is stalled.
  function downloadCopy() {
    const operation = diagnostics.begin('file.downloadCopy');
    try {
      const candidate = store.pendingCandidate;
      const sheetId = store.pendingSheetId || candidate?.workbook.active;
      const sheet = candidate ? candidate.workbook.sheets.find(s => s.id === sheetId) : store.sheet();
      const contents = encodeProjectFile(store, { candidate, sheetId });
      const name = projectFileName(candidate ? `${sheet.name} (unsaved copy)` : sheet.name);
      download(contents, name);
      ctx.toast(`Download started${candidate ? ' · unsaved copy' : ''}: ${name}. Check Downloads.`);
      operation.end({ unsaved: !!candidate });
    } catch (error) { operation.fail(error); ctx.toast(`Could not download project copy: ${error.message || error}`); }
  }
  function download(contents, name) {
    const url = browser.URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const a = doc.createElement('a'); a.href = url; a.download = name; doc.body.appendChild(a);
    try { a.click(); } finally { a.remove(); browser.setTimeout(() => browser.URL.revokeObjectURL(url), 4000); }
  }

  function paintSave() {
    if (!normalSave) return;
    const connected = !!store.sheet().fileToken;
    normalSave.querySelector('.tool-label').textContent = connected ? 'Save' : 'Save…';
    normalSave.title = connected ? 'Save changes to the connected .plan file (Ctrl/⌘+S)' : 'Choose a .plan file for this project (Ctrl/⌘+S)';
  }
  store.on(() => { paintSave(); paintControls(); }); paintSave(); paintControls();
  const save = () => writeProject(false), saveAs = () => writeProject(true);
  openButton.addEventListener('click', open);
  normalSave?.addEventListener('click', save);
  saveButton.addEventListener('click', saveAs);
  copyButton?.addEventListener('click', downloadCopy);
  doc.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || !['o', 's'].includes(e.key.toLowerCase())) return;
    e.preventDefault();
    if (doc.querySelector('.modal-back, #diagnostics-dialog[open], .dly-pop') || store._orig || store.pending) return;
    e.stopPropagation();
    // Each action awaits blur-triggered edits before reading its project.
    if (e.key.toLowerCase() === 'o') void open(); else if (e.shiftKey) void saveAs(); else void save();
  }, true);
  return { open, save, saveAs, downloadCopy, isBusy: () => busy };
}
