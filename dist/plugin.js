'use strict'

// Page Tag Record
// Remembers one page per folder for each account, so the account can continue
// where it left off next time.  Records are stored in one JSON file per
// account, with separate native and List-cache sections.

exports.version = 2.5
exports.description = "Remembers one page per folder for each account, so you can continue where you left off."
exports.apiRequired = 12.3
exports.repo = "hugo529100/hfs-Page-Tag-Record"
exports.frontend_js = 'main.js'
exports.frontend_css = 'style.css'
exports.config = {
    onlyFor: {
        type: 'username',
        multiple: true,
        frontend: true,
        label: "Only for accounts",
        helperText: "Leave empty to allow every signed-in account. Guests are never recorded.",
    },
    showToasts: {
        type: 'boolean',
        defaultValue: true,
        frontend: true,
        label: "Show notifications",
        helperText: "Turn off to hide record, clear and error notifications.",
    },
    keepDays: {
        type: 'number',
        defaultValue: 365,
        min: 0,
        unit: "days",
        label: "Keep records for",
        helperText: "Folder records older than this many days are deleted. Set 0 to keep them forever.",
    },
}
exports.changelog = [
    {
        "version": 2.5,
        "message": "Performance: pager-button titles are only written when the text actually changes. The sync routine is triggered by a body-wide MutationObserver, and assigning an identical title still emits a MutationRecord, so unconditional writes produced a high-frequency mutation loop (measured ~260 title writes per second while a file viewer was open) that could starve other plugins' DOM work.",
    },
    {
        "version": 2.4,
        "message": "Page 0 (the folder's first page) is never recorded or displayed; existing page-0 records are dropped on load.",
    },
    {
        "version": 2.3,
        "message": "Page records are separated by the current sort (field, direction, folders-first, numeric), so changing the sort does not point at the wrong content.",
    },
    {
        "version": 2.2,
        "message": "Multiple pages can be recorded per folder at the same time; each clicked page toggles independently.",
    },
    {
        "version": 2.1,
        "message": "One record per folder shared by the stock pager and List-cache; legacy native/listcache sections are merged on read.",
    },
    {
        "version": 2.0,
        "message": "Account files, one-year expiry, toggle to clear, touch long-press, range labels, tooltips and a breathing highlight.",
    },
]

const KIND_NATIVE = 'native'
const KIND_LISTCACHE = 'listcache'
const KINDS = [KIND_NATIVE, KIND_LISTCACHE]
const MAX_PATHS = 5000
const MAX_PAGE = 1_000_000
const MIN_RECORD_PAGE = 2 // page 0 is the folder's first page; it is never recorded
const MAX_PAGE_SIZE = 1_000_000
const DAY = 86_400_000

exports.init = async api => {
    const fs = api.require('fs')
    const nodePath = api.require('path')
    const crypto = api.require('crypto')
    const fsp = fs.promises

    const storageDir = String(api.storageDir || '')
    if (!storageDir)
        return {}
    const accountsDir = nodePath.join(storageDir, 'accounts')
    try { await fsp.mkdir(accountsDir, { recursive: true }) }
    catch (e) { api.log('[Page-Tag-Record] cannot create account folder', String(e)) }

    const cache = new Map() // username -> state
    const queues = new Map() // username -> last write promise

    const log = (...args) => {
        // api.log is always available; keep it quiet unless something failed.
        api.log('[Page-Tag-Record]', ...args)
    }

    function toInt(value, min, max) {
        const n = Number(value)
        if (!Number.isFinite(n) || !Number.isInteger(n))
            return null
        return n >= min && n <= max ? n : null
    }

    function safeDecode(value) {
        try { return decodeURI(String(value)) }
        catch { return String(value) }
    }

    function normalizePath(value) {
        if (typeof value !== 'string')
            return ''
        if (!value || value.length > 3000 || value.includes('\0'))
            return ''
        let p = safeDecode(value)
        if (!p.startsWith('/'))
            p = '/' + p
        p = p.replace(/\/{2,}/g, '/')
        if (!p.endsWith('/'))
            p += '/'
        return p
    }

    function normalizeSort(value) {
        if (typeof value !== 'string')
            return ''
        const sort = value.trim()
        if (!sort || sort.length > 120)
            return ''
        return /^[A-Za-z0-9_.:-]+(?:\|[A-Za-z0-9_.:-]+)*$/.test(sort) ? sort : ''
    }

    function normalizeRecord(raw) {
        if (!raw || typeof raw !== 'object')
            return null
        const page = toInt(raw.page, MIN_RECORD_PAGE, MAX_PAGE)
        if (page === null)
            return null
        const pageSize = toInt(raw.pageSize, 1, MAX_PAGE_SIZE) ?? 100
        const fallbackOffset = (page - 1) * pageSize
        const offset = toInt(raw.offset, 0, Number.MAX_SAFE_INTEGER) ?? fallbackOffset
        const at = toInt(raw.at, 0, Number.MAX_SAFE_INTEGER) ?? 0
        return { sort: normalizeSort(raw.sort), page, offset, pageSize, at }
    }

    function normalizeState(raw, username) {
        const state = { v: 5, username, pages: {} }
        if (!raw || typeof raw !== 'object')
            return state
        const merged = new Map() // path -> Map(sort|page -> record)
        merge(raw.pages)
        // v2 stored two sections; v3 stored one record per folder; v4 stored
        // one array per folder.  All are folded into v5 records carrying a sort.
        for (const kind of KINDS)
            merge(raw[kind])
        for (const [path, byRecord] of merged)
            state.pages[path] = Array.from(byRecord.values())
                .sort((a, b) => a.sort.localeCompare(b.sort) || a.page - b.page)
        return state

        function merge(source) {
            if (!source || typeof source !== 'object')
                return
            for (const [key, value] of Object.entries(source)) {
                const path = normalizePath(key)
                if (!path)
                    continue
                const list = Array.isArray(value) ? value : [value]
                let byRecord = merged.get(path)
                if (!byRecord) {
                    byRecord = new Map()
                    merged.set(path, byRecord)
                }
                for (const item of list) {
                    const record = normalizeRecord(item)
                    if (!record)
                        continue
                    const recordKey = record.sort + '\t' + record.page
                    const previous = byRecord.get(recordKey)
                    if (!previous || record.at >= previous.at)
                        byRecord.set(recordKey, record)
                }
            }
        }
    }

    function keepDays() {
        const raw = api.getConfig('keepDays')
        if (raw === '' || raw === null || raw === undefined)
            return 365
        const n = Number(raw)
        return Number.isFinite(n) && n >= 0 ? n : 365
    }

    function cutoff() {
        const days = keepDays()
        return days > 0 ? Date.now() - days * DAY : 0
    }

    // Folder records are kept for a configurable time since they were last
    // recorded.  0 disables expiry.
    function pruneState(state) {
        const limit = cutoff()
        if (!limit)
            return false
        let changed = false
        for (const [path, list] of Object.entries(state.pages)) {
            const kept = list.filter(record => record.at && record.at >= limit)
            if (kept.length === list.length)
                continue
            changed = true
            if (kept.length)
                state.pages[path] = kept
            else
                delete state.pages[path]
        }
        return changed
    }

    function hasRecords(state) {
        return Object.values(state.pages).some(list => Array.isArray(list) && list.length > 0)
    }

    function trimState(state) {
        const entries = Object.entries(state.pages)
        if (entries.length <= MAX_PATHS)
            return
        entries.sort((a, b) => latestAt(a[1]) - latestAt(b[1]))
        for (let i = 0; i < entries.length - MAX_PATHS; i++)
            delete state.pages[entries[i][0]]

        function latestAt(list) {
            return Math.max(0, ...(list || []).map(record => record.at || 0))
        }
    }

    // The file name is readable for ASCII usernames and ends with a hash so
    // case-insensitive file systems cannot merge two different accounts.
    function accountFile(username) {
        const base = username
            .replace(/[^A-Za-z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 40) || 'account'
        const digest = crypto.createHash('sha1').update(username, 'utf8').digest('hex').slice(0, 10)
        return nodePath.join(accountsDir, base + '-' + digest + '.json')
    }

    function queueAccount(username, task) {
        const previous = queues.get(username) || Promise.resolve()
        const next = previous.then(task, task)
        queues.set(username, next.catch(() => {}))
        return next
    }

    async function save(username, state) {
        pruneState(state)
        trimState(state)
        const file = accountFile(username)
        if (!hasRecords(state)) {
            cache.delete(username)
            try { await fsp.unlink(file) }
            catch (e) { if (e?.code !== 'ENOENT') throw e }
            return
        }
        await fsp.mkdir(accountsDir, { recursive: true })
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`
        const body = JSON.stringify({
            v: 5,
            username,
            pages: state.pages,
        }, null, 2)
        try {
            await fsp.writeFile(temp, body, 'utf8')
            await fsp.rename(temp, file)
        }
        catch (e) {
            try { await fsp.unlink(temp) }
            catch { /* best effort */ }
            throw e
        }
    }

    async function load(username) {
        const cached = cache.get(username)
        if (cached)
            return cached
        let raw
        try { raw = JSON.parse(await fsp.readFile(accountFile(username), 'utf8')) }
        catch (e) {
            if (e?.code !== 'ENOENT')
                log('cannot read account file', username, String(e))
        }
        const state = normalizeState(raw, username)
        cache.set(username, state)
        state.pruned = pruneState(state)
        return state
    }

    async function pruneAll() {
        if (!keepDays())
            return
        let files
        try { files = await fsp.readdir(accountsDir) }
        catch { return }
        for (const name of files) {
            if (!name.endsWith('.json'))
                continue
            const file = nodePath.join(accountsDir, name)
            let raw
            try { raw = JSON.parse(await fsp.readFile(file, 'utf8')) }
            catch { continue }
            const username = typeof raw.username === 'string' ? raw.username : ''
            if (!username)
                continue
            await queueAccount(username, async () => {
                const state = cache.get(username) || normalizeState(raw, username)
                if (pruneState(state))
                    await save(username, state)
            }).catch(e => log('cannot prune account file', name, String(e)))
        }
    }

    function onlyFor() {
        const configured = api.getConfig('onlyFor')
        return Array.isArray(configured) ? configured : configured ? [configured] : []
    }

    function requireUser(ctx) {
        let username = ''
        try { username = String(api.getCurrentUsername(ctx) || '') }
        catch (e) { log('getCurrentUsername failed', String(e)) }
        if (!username)
            return ''
        const allowed = onlyFor()
        return !allowed.length || allowed.includes(username) ? username : ''
    }

    async function pageTag_get(params, ctx) {
        const username = requireUser(ctx)
        if (!username)
            return { ok: false, reason: 'auth' }
        const path = normalizePath(params?.path)
        const hasSort = params != null && Object.prototype.hasOwnProperty.call(params, 'sort')
        const sort = hasSort ? normalizeSort(params.sort) : ''
        if (!path || (hasSort && !sort))
            return { ok: false, reason: 'bad' }
        const state = await load(username)
        if (state.pruned) {
            state.pruned = false
            await queueAccount(username, () => save(username, state))
                .catch(e => log('cannot save pruned account file', username, String(e)))
        }
        let records = state.pages[path] || []
        if (sort) {
            // Legacy records did not know the sort.  Tie them to the sort that
            // is asking for them, once, so later sort switches stay separate.
            let changed = false
            for (const record of records)
                if (!record.sort) {
                    record.sort = sort
                    changed = true
                }
            if (changed)
                await queueAccount(username, () => save(username, state))
                    .catch(e => log('cannot migrate sort', username, String(e)))
            records = records.filter(record => record.sort === sort)
        }
        return {
            ok: true,
            path,
            sort: sort || null,
            records: records.map(record => ({ ...record })),
            now: Date.now(),
        }
    }

    async function pageTag_record(params, ctx) {
        const username = requireUser(ctx)
        if (!username)
            return { ok: false, reason: 'auth' }
        const path = normalizePath(params?.path)
        const page = toInt(params?.page, MIN_RECORD_PAGE, MAX_PAGE)
        const pageSize = toInt(params?.pageSize, 1, MAX_PAGE_SIZE)
        const hasSort = params != null && Object.prototype.hasOwnProperty.call(params, 'sort')
        const sort = hasSort ? normalizeSort(params.sort) : ''
        if (!path || page === null || pageSize === null || (hasSort && !sort))
            return { ok: false, reason: 'bad' }
        const fallbackOffset = (page - 1) * pageSize
        const offset = toInt(params?.offset, 0, Number.MAX_SAFE_INTEGER) ?? fallbackOffset

        return queueAccount(username, async () => {
            const state = await load(username)
            const before = (state.pages[path] || []).slice()
            const list = before.slice()
            const index = list.findIndex(record => record.page === page && (record.sort === sort || !record.sort))
            const previous = index >= 0 ? list[index] : null
            if (previous && previous.sort === sort && previous.offset === offset && previous.pageSize === pageSize) {
                return {
                    ok: true,
                    path,
                    sort: sort || null,
                    records: visible(list).map(record => ({ ...record })),
                    unchanged: true,
                }
            }

            const record = { sort, page, offset, pageSize, at: Date.now() }
            if (index >= 0)
                list[index] = record
            else
                list.push(record)
            list.sort((a, b) => a.sort.localeCompare(b.sort) || a.page - b.page)
            state.pages[path] = list
            try { await save(username, state) }
            catch (e) {
                if (before.length)
                    state.pages[path] = before
                else
                    delete state.pages[path]
                log('cannot record', username, path, String(e))
                return { ok: false, reason: 'save' }
            }
            return {
                ok: true,
                path,
                sort: sort || null,
                records: visible(list).map(record => ({ ...record })),
            }

            function visible(records) {
                return sort ? records.filter(record => record.sort === sort) : records.filter(record => !record.sort)
            }
        })
    }

    async function pageTag_clear(params, ctx) {
        const username = requireUser(ctx)
        if (!username)
            return { ok: false, reason: 'auth' }
        const path = normalizePath(params?.path)
        const hasPage = params != null && Object.prototype.hasOwnProperty.call(params, 'page')
        const page = hasPage ? toInt(params.page, 1, MAX_PAGE) : null
        const hasSort = params != null && Object.prototype.hasOwnProperty.call(params, 'sort')
        const sort = hasSort ? normalizeSort(params.sort) : ''
        if (!path || (hasPage && page === null) || (hasSort && !sort))
            return { ok: false, reason: 'bad' }

        return queueAccount(username, async () => {
            const state = await load(username)
            const before = (state.pages[path] || []).slice()
            if (!before.length)
                return { ok: true, path, sort: sort || null, cleared: false, records: [] }

            const list = before.filter(record => {
                const sameSort = !sort || record.sort === sort || (page !== null && !record.sort)
                const samePage = page === null || record.page === page
                return !(sameSort && samePage)
            })
            if (list.length === before.length)
                return {
                    ok: true,
                    path,
                    sort: sort || null,
                    cleared: false,
                    records: filterRecords(before).map(record => ({ ...record })),
                }
            if (list.length)
                state.pages[path] = list
            else
                delete state.pages[path]
            try { await save(username, state) }
            catch (e) {
                if (before.length)
                    state.pages[path] = before
                log('cannot clear', username, path, String(e))
                return { ok: false, reason: 'save' }
            }
            return {
                ok: true,
                path,
                sort: sort || null,
                cleared: true,
                records: filterRecords(list).map(record => ({ ...record })),
            }

            function filterRecords(records) {
                return sort ? records.filter(record => record.sort === sort) : records
            }
        })
    }

    api.setTimeout(() => { pruneAll().catch(e => log('periodic prune failed', String(e))) }, 5_000)
    api.setInterval(() => { pruneAll().catch(e => log('periodic prune failed', String(e))) }, DAY)

    return {
        customRest: {
            pageTag_get,
            pageTag_record,
            pageTag_clear,
        },
    }
}
