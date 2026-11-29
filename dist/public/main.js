'use strict';

// Page Tag Record - frontend
//
// Right-click a page button (or long-press it on a touch screen) to remember
// that page for the signed-in account.  Right-clicking the remembered page
// again clears it.  The remembered range is forced into the bar when the pager
// collapses labels, and is styled by style.css.

(() => {
    const HFS = window.HFS
    if (!HFS || !HFS.state || typeof HFS.watchState !== 'function'
        || typeof HFS.customRestCall !== 'function') return
    if (location.pathname.includes('/~/admin/')) return

    const KIND_NATIVE = 'native'
    const KIND_LISTCACHE = 'listcache'
    const REC_CLASS = 'pt-recorded'
    const INJECTED_ATTR = 'data-pt-injected'
    const PAGE_SELECTOR = '#paging-middle > button, #lc-paging-middle > button'
    const SYNC_DELAY = 40
    const RETRY_MS = 60
    const RETRY_LIMIT = 3000
    const LONG_PRESS_MS = 550
    const TOUCH_MOVE_PX = 10
    const TOUCH_SUPPRESS_MS = 1000

    const conf = HFS.getPluginConfig?.() || {}
    const ONLY_FOR = Array.isArray(conf.onlyFor) ? conf.onlyFor : conf.onlyFor ? [conf.onlyFor] : []
    const SHOW_TOASTS = conf.showToasts !== false

    const state = {
        records: new Map(),
        seq: new Map(),
        inflight: new Set(),
        lastFetchKey: '',
        revealKey: '',
        applying: false,
        timer: 0,
        observer: null,
    }

    let touch = null
    let suppressContextUntil = 0
    let suppressClickUntil = 0

    function toast(message, type) {
        if (!SHOW_TOASTS) return
        try { HFS.toast?.(message, type) }
        catch { /* ignore */ }
    }

    function currentUsername() {
        try { return String(HFS.state.username || '') }
        catch { return '' }
    }

    function currentPath() {
        try { return String(HFS.state.uri || location.pathname || '/') }
        catch { return '/' }
    }

    function allowed(username) {
        return Boolean(username) && (!ONLY_FOR.length || ONLY_FOR.includes(username))
    }

    function safeDecode(value) {
        try { return decodeURI(String(value)) }
        catch { return String(value) }
    }

    function normalizePath(value) {
        let p = safeDecode(value || '/')
        if (!p.startsWith('/')) p = '/' + p
        p = p.replace(/\/{2,}/g, '/')
        if (!p.endsWith('/')) p += '/'
        return p
    }

    function normalizeRecord(raw) {
        if (!raw || typeof raw !== 'object') return null
        const page = Math.floor(Number(raw.page))
        if (!(page >= 2 && page <= 1_000_000)) return null
        const pageSize = Math.floor(Number(raw.pageSize))
        const offset = Math.floor(Number(raw.offset))
        return {
            sort: typeof raw.sort === 'string' ? raw.sort : '',
            page,
            offset: Number.isFinite(offset) && offset >= 0 ? offset : 0,
            pageSize: Number.isFinite(pageSize) && pageSize >= 1 ? pageSize : 100,
            at: Number(raw.at) || 0,
        }
    }

    function normalizeRecords(res) {
        const source = Array.isArray(res?.records) ? res.records
            : res?.record ? [res.record] : []
        const byPage = new Map()
        for (const raw of source) {
            const record = normalizeRecord(raw)
            if (!record) continue
            const previous = byPage.get(record.page)
            if (!previous || record.at >= previous.at)
                byPage.set(record.page, record)
        }
        return Array.from(byPage.values()).sort((a, b) => a.page - b.page)
    }

    function currentSort() {
        const by = String(HFS.state.sort_by || 'name')
        const direction = HFS.state.invert_order ? 'desc' : 'asc'
        const folders = HFS.state.folders_first === false ? 'files' : 'folders'
        const numeric = HFS.state.sort_numerics ? 'numeric' : 'text'
        return `${by}|${direction}|${folders}|${numeric}`
    }

    function recordKey(path, user, sort) {
        return user + '|' + sort + '|' + path
    }

    function isShown(el) {
        if (!el || !el.getClientRects().length) return false
        const style = getComputedStyle(el)
        return style.display !== 'none' && style.visibility !== 'hidden'
    }

    function listIsFiltered() {
        try {
            return Boolean(HFS.state.filteredList)
                || document.body.classList.contains('lc-filtering')
        }
        catch { return false }
    }

    function pagerBox() {
        const lc = document.getElementById('lc-paging')
        if (lc && isShown(lc)) {
            const middle = lc.querySelector('#lc-paging-middle')
            if (middle)
                return { kind: KIND_LISTCACHE, pager: lc, middle, pages: Number(lc.dataset.pages) || 0 }
        }
        const native = document.getElementById('paging')
        if (native && isShown(native)) {
            const middle = native.querySelector('#paging-middle')
            if (middle) {
                const pageSize = nativePageSize()
                const total = (HFS.state.list || []).length
                return {
                    kind: KIND_NATIVE,
                    pager: native,
                    middle,
                    pages: Math.max(0, Math.ceil(total / pageSize)),
                }
            }
        }
        return null
    }

    function nativePageSize() {
        const n = Math.floor(Number(HFS.state.page_size) || 0)
        return n > 0 ? n : 100
    }

    // The record is shared by both pagers and stores the page index.  The two
    // pagers address the same folder pages, so the same index is used.
    function targetIndex(_box, record) {
        return Math.max(0, record.page - 1)
    }

    function inferListCachePageSize(middle) {
        for (const button of middle.querySelectorAll('button[data-page]')) {
            const index = Number(button.dataset.page)
            const offset = parsePageLabel(button.textContent)
            if (index > 0 && offset !== null && offset > 0) {
                const size = Math.round(offset / index)
                if (size > 0) return size
            }
        }
        return 0
    }

    function pageSizeFor(box, record) {
        if (box.kind === KIND_NATIVE) return nativePageSize()
        return inferListCachePageSize(box.middle)
            || (record && record.pageSize)
            || 100
    }

    function totalItems(box) {
        if (box.kind === KIND_NATIVE)
            return (HFS.state.list || []).length
        const stats = document.getElementById('lc-stats')
        const match = stats && /(\d[\d,]*)\s*items?/i.exec(stats.textContent || '')
        return match ? Number(match[1].replace(/,/g, '')) : 0
    }

    function rangeFor(box, index) {
        const pageSize = pageSizeFor(box)
        const start = index * pageSize
        const total = totalItems(box)
        let end = start + pageSize - 1
        if (total > 0)
            end = Math.min(end, total - 1)
        return { start, end: Math.max(start, end) }
    }

    function rangeText(box, index) {
        const range = rangeFor(box, index)
        return range.start === range.end ? String(range.start) : range.start + '–' + range.end
    }

    function parsePageLabel(value) {
        const text = String(value || '').trim().replace(/\s+/g, '')
        if (!text) return null
        let match = /^(\d+(?:\.\d+)?)K$/i.exec(text)
        if (match) return Math.round(Number(match[1]) * 1000)
        match = /^(\d+)$/.exec(text)
        return match ? Number(match[1]) : null
    }

    function formatPageLabel(index, pageSize, shrink) {
        const offset = index * pageSize
        return shrink && index % 10 === 0 && offset >= 1000
            ? (offset / 1000) + 'K'
            : String(offset)
    }

    function buttonIndex(box, button) {
        if (!button || button.tagName !== 'BUTTON') return null
        if (button.dataset.ptPage !== undefined)
            return Number(button.dataset.ptPage)
        if (box.kind === KIND_LISTCACHE) {
            const n = Number(button.dataset.page)
            return Number.isFinite(n) ? n : null
        }
        if (!box.middle.contains(button)) return null
        const offset = parsePageLabel(button.textContent)
        if (offset === null) return null
        return Math.round(offset / nativePageSize())
    }

    function findPageButton(box, index) {
        const real = findRealPageButton(box, index)
        if (real) return real
        for (const button of box.middle.querySelectorAll('button[' + INJECTED_ATTR + ']')) {
            if (buttonIndex(box, button) === index) return button
        }
        return null
    }

    function findRealPageButton(box, index) {
        for (const button of box.middle.querySelectorAll('button')) {
            if (button.hasAttribute(INJECTED_ATTR)) continue
            if (buttonIndex(box, button) === index) return button
        }
        return null
    }

    function currentIndex(box) {
        if (box.kind === KIND_LISTCACHE) {
            const page = Number(box.pager.dataset.current)
            if (Number.isFinite(page) && page >= 1) return page - 1
        }
        const toggled = box.middle.querySelector('button.toggled')
        if (toggled) {
            const index = buttonIndex(box, toggled)
            if (index !== null) return index
        }
        return 0
    }

    function cleanRecorded(keep) {
        const keepSet = keep instanceof Set ? keep : keep ? new Set([keep]) : new Set()
        for (const button of document.querySelectorAll(PAGE_SELECTOR)) {
            if (keepSet.has(button)) continue
            button.classList.remove(REC_CLASS)
            if (button.dataset.ptRecorded) {
                delete button.dataset.ptRecorded
                button.removeAttribute('title')
            }
            if (button.hasAttribute(INJECTED_ATTR)) button.remove()
        }
    }

    function cleanAll() {
        cleanRecorded(null)
    }

    function injectPageButton(box, index, record) {
        const pageSize = pageSizeFor(box, record)
        const shrink = box.pages > 20
        const button = document.createElement('button')
        button.type = 'button'
        button.dataset.ptPage = String(index)
        if (!button.hasAttribute(INJECTED_ATTR)) button.setAttribute(INJECTED_ATTR, '1')
        button.className = REC_CLASS
        button.textContent = formatPageLabel(index, pageSize, shrink)
        button.addEventListener('click', ev => {
            ev.preventDefault()
            ev.stopPropagation()
            navigateTo(box.kind, index)
        })

        let before = null
        for (const child of box.middle.children) {
            if (child.tagName !== 'BUTTON') continue
            const other = buttonIndex(box, child)
            if (other !== null && other > index) {
                before = child
                break
            }
        }
        box.middle.insertBefore(button, before)
        return button
    }

    function decorateTitles(box, records) {
        if (!box)
            return
        const recorded = new Set((records || []).map(record => targetIndex(box, record)))
        // 只在文字真的不同時才寫 title。
        // 這個函式由 body 的 MutationObserver 觸發，而「寫入相同值」本身也會產生
        // MutationRecord；無條件寫入等於每次 DOM 變動都製造一整排新變動，
        // 會跟其他外掛的 observer 形成高頻迴圈（實測約 260 次/秒）。
        const setTitle = (el, text) => {
            if (el && el.title !== text)
                el.title = text
        }
        for (const button of box.middle.querySelectorAll('button')) {
            const index = buttonIndex(box, button)
            if (index === null) continue
            const range = rangeText(box, index)
            setTitle(button, recorded.has(index)
                ? 'Recorded range ' + range + '. Click to open.'
                : 'Right-click or long-press to record range ' + range + '.')
        }
        if (box.pages > 0) {
            const first = box.pager.firstElementChild
            const last = box.pager.lastElementChild
            if (first && first.tagName === 'BUTTON')
                setTitle(first, 'First page. Page 0 is not recorded.')
            if (last && last.tagName === 'BUTTON')
                setTitle(last, recorded.has(box.pages - 1)
                    ? 'Recorded range ' + rangeText(box, box.pages - 1) + '. Click to open.'
                    : 'Last page. Right-click or long-press to record range ' + rangeText(box, box.pages - 1) + '.')
        }
    }

    function applyRecords(box, records, revealKey) {
        if (!records || !records.length) {
            cleanRecorded(null)
            return
        }
        const keep = new Set()
        const placed = []
        for (const record of records) {
            const target = targetIndex(box, record)
            if (target < 0 || (box.pages > 0 && target >= box.pages))
                continue
            let button = findPageButton(box, target)
            if (!button) button = injectPageButton(box, target, record)
            if (!button) continue
            keep.add(button)
            placed.push({ button, record })
        }
        cleanRecorded(keep)
        for (const item of placed) {
            if (!item.button.classList.contains(REC_CLASS)) item.button.classList.add(REC_CLASS)
            item.button.dataset.ptRecorded = '1'
        }
        // A single marker is scrolled into view; with several markers there is
        // no single useful scroll position, so leave the bar where the user is.
        if (placed.length === 1)
            revealMarker(box, placed[0].button, revealKey)
    }

    function revealMarker(box, button, revealKey) {
        if (!button || !revealKey || state.revealKey === revealKey) return
        const middle = box.middle
        requestAnimationFrame(() => {
            if (!middle.isConnected || !button.isConnected) return
            const middleRect = middle.getBoundingClientRect()
            const buttonRect = button.getBoundingClientRect()
            if (!middleRect.width) return
            const visible = buttonRect.right > middleRect.left + 2 && buttonRect.left < middleRect.right - 2
            state.revealKey = revealKey
            if (visible) return
            const max = middle.scrollWidth - middle.clientWidth
            if (max <= 0) return
            let target = middle.scrollLeft + (buttonRect.left - middleRect.left)
                - (middle.clientWidth - buttonRect.width) / 2
            target = Math.max(0, Math.min(max, target))
            if (Math.abs(target - middle.scrollLeft) < 1) return
            middle.scrollLeft = target
        })
    }

    function scheduleSync() {
        if (state.timer) return
        state.timer = setTimeout(() => {
            state.timer = 0
            sync()
        }, SYNC_DELAY)
    }

    function sync() {
        if (state.applying) return
        const box = pagerBox()
        const user = currentUsername()
        if (!box || !allowed(user) || listIsFiltered()) {
            cleanAll()
            return
        }
        const path = normalizePath(currentPath())
        const sort = currentSort()
        const key = recordKey(path, user, sort)
        state.applying = true
        try {
            const records = state.records.get(key) || []
            if (records.length) {
                const revealKey = key + '|' + records.map(record => record.at).join('.')
                applyRecords(box, records, revealKey)
            }
            else cleanAll()
            decorateTitles(box, records)

            if (state.lastFetchKey !== key && !state.inflight.has(key)) {
                state.lastFetchKey = key
                fetchRecords(path, user, sort, key)
            }
        }
        finally {
            state.applying = false
        }
    }

    function fetchRecords(path, user, sort, key) {
        const atStart = state.seq.get(key) || 0
        state.inflight.add(key)
        HFS.customRestCall('pageTag_get', { path, sort }).then(res => {
            state.inflight.delete(key)
            if ((state.seq.get(key) || 0) !== atStart) return
            if (currentUsername() !== user) return
            if (currentSort() !== sort) return
            if (normalizePath(currentPath()) !== path) return
            if (!res || !res.ok) {
                if (res && res.reason === 'auth') {
                    state.records.delete(key)
                    scheduleSync()
                }
                else if (state.lastFetchKey === key) state.lastFetchKey = ''
                return
            }
            state.records.set(key, normalizeRecords(res))
            scheduleSync()
        }, () => {
            state.inflight.delete(key)
            if (state.lastFetchKey === key) state.lastFetchKey = ''
        })
    }

    function stopEvent(ev) {
        ev.preventDefault()
        ev.stopPropagation()
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
    }

    function pageIndexAt(box, target) {
        if (!(target instanceof Element))
            return null
        if (target.closest('#alphabet-paging'))
            return null
        const button = target.closest('button')
        if (button && box.middle.contains(button))
            return buttonIndex(box, button)
        if (button && button === box.pager.firstElementChild)
            return 0
        if (button && button === box.pager.lastElementChild)
            return Math.max(0, box.pages - 1)
        return currentIndex(box)
    }

    function recordPage(box, index) {
        if (index <= 0) return
        const user = currentUsername()
        const path = normalizePath(currentPath())
        const sort = currentSort()
        const key = recordKey(path, user, sort)
        const previous = (state.records.get(key) || []).slice()
        const pageSize = pageSizeFor(box, previous[0])
        const page = index + 1
        const offset = index * pageSize
        const record = { sort, page, offset, pageSize, at: Date.now() }
        const next = previous.filter(item => item.page !== page)
        next.push(record)
        next.sort((a, b) => a.page - b.page)
        const seq = (state.seq.get(key) || 0) + 1

        state.seq.set(key, seq)
        state.records.set(key, next)
        scheduleSync()

        HFS.customRestCall('pageTag_record', {
            path,
            sort,
            page,
            offset,
            pageSize,
        }).then(res => {
            if ((state.seq.get(key) || 0) !== seq) return
            if (!res || !res.ok) {
                state.records.set(key, previous)
                scheduleSync()
                toast(res && res.reason === 'auth'
                    ? 'Your session expired; the page was not saved.'
                    : 'Could not save the page. Try again.', 'error')
                return
            }
            const saved = normalizeRecords(res)
            state.records.set(key, saved)
            scheduleSync()
            const savedPage = saved.find(item => item.page === page) || record
            toast('Recorded range ' + rangeText(box, targetIndex(box, savedPage)) + '.', 'success')
        }, () => {
            if ((state.seq.get(key) || 0) !== seq) return
            state.records.set(key, previous)
            scheduleSync()
            toast('Could not save the page. Try again.', 'error')
        })
    }

    function clearPage(box, record) {
        const user = currentUsername()
        const path = normalizePath(currentPath())
        const sort = currentSort()
        const key = recordKey(path, user, sort)
        const previous = (state.records.get(key) || []).slice()
        const range = rangeText(box, targetIndex(box, record))
        const next = previous.filter(item => item.page !== record.page)
        const seq = (state.seq.get(key) || 0) + 1

        state.seq.set(key, seq)
        state.records.set(key, next)
        scheduleSync()

        HFS.customRestCall('pageTag_clear', { path, sort, page: record.page }).then(res => {
            if ((state.seq.get(key) || 0) !== seq) return
            if (!res || !res.ok) {
                state.records.set(key, previous)
                scheduleSync()
                toast(res && res.reason === 'auth'
                    ? 'Your session expired; the record was not cleared.'
                    : 'Could not clear the record. Try again.', 'error')
                return
            }
            state.records.set(key, normalizeRecords(res))
            scheduleSync()
            toast('Cleared range ' + range + '.', 'success')
        }, () => {
            if ((state.seq.get(key) || 0) !== seq) return
            state.records.set(key, previous)
            scheduleSync()
            toast('Could not clear the record. Try again.', 'error')
        })
    }

    function togglePage(box, index) {
        const user = currentUsername()
        if (!allowed(user)) {
            toast('Sign in to record a page.', 'warning')
            return
        }
        if (listIsFiltered()) {
            toast('Clear the filter before recording a page.', 'warning')
            return
        }
        if (index <= 0) {
            toast('Page 0 is not recorded.', 'warning')
            return
        }
        const path = normalizePath(currentPath())
        const sort = currentSort()
        const key = recordKey(path, user, sort)
        const records = state.records.get(key) || []
        const current = records.find(record => targetIndex(box, record) === index) || null
        if (current) {
            clearPage(box, current)
            return
        }
        recordPage(box, index)
    }

    function navigateTo(kind, index) {
        const box = pagerBox()
        if (!box || box.kind !== kind) return
        if (index === currentIndex(box)) return
        if (index === 0) {
            const first = box.pager.firstElementChild
            if (first && first.tagName === 'BUTTON') {
                first.click()
                return
            }
        }
        const direct = findRealPageButton(box, index)
        if (direct) {
            direct.click()
            return
        }
        if (box.pages > 0 && box.pages <= 20) return
        const anchor = Math.floor(index / 10) * 10
        const anchorButton = anchor === 0
            ? box.pager.firstElementChild
            : findRealPageButton(box, anchor)
        if (!anchorButton || anchorButton.tagName !== 'BUTTON') {
            toast('That page could not be opened.', 'warning')
            return
        }
        anchorButton.click()
        const started = Date.now()
        const retry = () => {
            const current = pagerBox()
            if (!current || current.kind !== kind) return
            const button = findRealPageButton(current, index)
            if (button) {
                button.click()
                return
            }
            if (Date.now() - started > RETRY_LIMIT) {
                toast('The page did not finish loading.', 'warning')
                return
            }
            setTimeout(retry, RETRY_MS)
        }
        setTimeout(retry, RETRY_MS)
    }

    function onContextMenu(ev) {
        const box = pagerBox()
        if (!box || !box.pager.contains(ev.target)) return

        // A touch long-press is handled by the pointer timer.  The browser may
        // still fire contextmenu before or after it; swallow both cases.
        if (touch && !touch.fired) {
            stopEvent(ev)
            return
        }
        if (Date.now() < suppressContextUntil) {
            stopEvent(ev)
            return
        }

        const index = pageIndexAt(box, ev.target)
        if (index === null || !Number.isFinite(index) || index < 0) return
        stopEvent(ev)
        if (listIsFiltered()) {
            toast('Clear the filter before recording a page.', 'warning')
            return
        }
        togglePage(box, index)
    }

    function cancelTouch() {
        if (!touch) return
        clearTimeout(touch.timer)
        touch = null
    }

    function onPointerDown(ev) {
        if (ev.pointerType !== 'touch') return
        const box = pagerBox()
        if (!box || !box.pager.contains(ev.target)) return
        const index = pageIndexAt(box, ev.target)
        if (index === null) return
        cancelTouch()
        touch = {
            x: ev.clientX,
            y: ev.clientY,
            box,
            index,
            fired: false,
            timer: 0,
        }
        touch.timer = setTimeout(() => {
            if (!touch || touch.fired) return
            touch.fired = true
            suppressContextUntil = Date.now() + TOUCH_SUPPRESS_MS
            suppressClickUntil = Date.now() + TOUCH_SUPPRESS_MS
            try { navigator.vibrate?.(15) }
            catch { /* ignore */ }
            togglePage(touch.box, touch.index)
        }, LONG_PRESS_MS)
    }

    function onPointerMove(ev) {
        if (!touch || touch.fired) return
        if (Math.abs(ev.clientX - touch.x) > TOUCH_MOVE_PX || Math.abs(ev.clientY - touch.y) > TOUCH_MOVE_PX)
            cancelTouch()
    }

    function onPointerUp() {
        if (touch && !touch.fired) cancelTouch()
        else if (touch) touch = null
    }

    function onClickCapture(ev) {
        if (Date.now() >= suppressClickUntil) return
        ev.preventDefault()
        ev.stopPropagation()
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation()
    }

    function observe() {
        if (state.observer) return
        state.observer = new MutationObserver(() => scheduleSync())
        state.observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
        })
    }

    HFS.watchState('uri', () => {
        state.revealKey = ''
        scheduleSync()
    }, true)
    HFS.watchState('username', () => {
        state.lastFetchKey = ''
        scheduleSync()
    }, true)
    for (const sortKey of ['sort_by', 'invert_order', 'folders_first', 'sort_numerics'])
        HFS.watchState(sortKey, () => {
            state.revealKey = ''
            state.lastFetchKey = ''
            scheduleSync()
        }, true)
    HFS.watchState('page_size', () => scheduleSync(), true)
    window.addEventListener('contextmenu', onContextMenu, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', cancelTouch, true)
    window.addEventListener('click', onClickCapture, true)
    window.addEventListener('popstate', scheduleSync)
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) scheduleSync()
    })
    observe()
    setTimeout(scheduleSync, 0)
    setInterval(scheduleSync, 2500)
})()
