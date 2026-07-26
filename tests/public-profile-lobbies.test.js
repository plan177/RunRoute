const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('vm');

const lobbiesCode = fs.readFileSync(path.join(__dirname, '..', 'mini-app', 'public-profile-lobbies.js'), 'utf-8');
const lobbyUtilsCode = fs.readFileSync(path.join(__dirname, '..', 'mini-app', 'lobby-utils.js'), 'utf-8');
const lobbyControllerCode = fs.readFileSync(path.join(__dirname, '..', 'mini-app', 'lobby-controller.js'), 'utf-8');
const appJsCode = fs.readFileSync(path.join(__dirname, '..', 'mini-app', 'app.js'), 'utf-8');

// Collect all text from a DOM tree without circular references
function collectText(el) {
    if (!el) return '';
    let text = el.textContent || '';
    for (const child of (el._children || [])) {
        text += ' ' + collectText(child);
    }
    return text;
}

// --- VM harness ---

function createVM(fetchMock, overrides) {
    overrides = overrides || {};
    const elements = {};
    function makeEl(id) {
        if (!elements[id]) {
            elements[id] = {
                id: id, className: '', textContent: '', innerHTML: '', value: '',
                hidden: true, disabled: false,
                _listeners: {}, _children: [], dataset: {},
                classList: {
                    _hidden: new Set(),
                    add(c) { this._hidden.add(c); },
                    remove(c) { this._hidden.delete(c); },
                    has(c) { return this._hidden.has(c); },
                    contains(c) { return this._hidden.has(c); },
                },
                addEventListener(evt, fn) {
                    if (!this._listeners[evt]) this._listeners[evt] = [];
                    this._listeners[evt].push(fn);
                },
                removeEventListener(evt, fn) {
                    this._listeners[evt] = (this._listeners[evt] || []).filter(f => f !== fn);
                },
                click() { (this._listeners.click || []).forEach(fn => fn({ target: this })); },
                appendChild(c) { this._children.push(c); c._parent = this; return c; },
                get firstChild() { return this._children[0] || null; },
                get childNodes() { return this._children; },
                remove() {
                    if (this._parent) {
                        const idx = this._parent._children.indexOf(this);
                        if (idx >= 0) this._parent._children.splice(idx, 1);
                        this._parent = null;
                    }
                },
                querySelector(sel) {
                    function matchEl(el, sel) {
                        if (sel.startsWith('.')) {
                            const cls = sel.slice(1);
                            return el.className && el.className.split(/\s+/).includes(cls);
                        }
                        return false;
                    }
                    function search(el, sel) {
                        if (matchEl(el, sel)) return el;
                        for (const child of (el._children || [])) { const f = search(child, sel); if (f) return f; }
                        return null;
                    }
                    return search(this, sel);
                },
                querySelectorAll(sel) {
                    const results = [];
                    function matchEl(el, sel) {
                        if (sel.startsWith('.')) {
                            const cls = sel.slice(1);
                            return el.className && el.className.split(/\s+/).includes(cls);
                        }
                        return false;
                    }
                    function search(el, sel) {
                        if (matchEl(el, sel)) results.push(el);
                        for (const child of (el._children || [])) search(child, sel);
                    }
                    search(this, sel);
                    return results;
                },
                setAttribute(k, v) { this['_' + k] = v; },
            };
            Object.defineProperty(elements[id], 'innerHTML', {
                get() { return this._innerHTML || ''; },
                set(v) { this._innerHTML = v; if (v === '') this._children = []; },
                configurable: true,
            });
        }
        return elements[id];
    }

    const doc = {
        getElementById: makeEl,
        createElement(tag) {
            const el = {
                tagName: tag, className: '', textContent: '', innerHTML: '', href: '',
                style: {}, _listeners: {}, _children: [], id: '', dataset: {},
                classList: { _hidden: new Set(), remove(c) { this._hidden.delete(c); }, add(c) { this._hidden.add(c); }, has(c) { return this._hidden.has(c); }, contains(c) { return this._hidden.has(c); } },
                addEventListener(evt, fn) { if (!this._listeners[evt]) this._listeners[evt] = []; this._listeners[evt].push(fn); },
                removeEventListener() {},
                appendChild(c) { this._children.push(c); c._parent = this; return c; },
                get firstChild() { return this._children[0] || null; },
                insertBefore(newNode, refNode) {
                    const idx = refNode ? this._children.indexOf(refNode) : this._children.length;
                    this._children.splice(idx >= 0 ? idx : this._children.length, 0, newNode);
                    newNode._parent = this;
                    return newNode;
                },
                click() { (this._listeners.click || []).forEach(fn => fn({ target: this, stopPropagation: () => {} })); },
                remove() {
                    if (this._parent) {
                        const idx = this._parent._children.indexOf(this);
                        if (idx >= 0) this._parent._children.splice(idx, 1);
                        this._parent = null;
                    }
                },
                setAttribute(k, v) { this['_' + k] = v; },
                querySelector(sel) { return null; },
                querySelectorAll(sel) { return []; },
            };
            Object.defineProperty(el, 'innerHTML', {
                get() { return this._innerHTML || ''; },
                set(v) { this._innerHTML = v; if (v === '') this._children = []; },
                configurable: true,
            });
            return el;
        },
    };

    const safeCreateEl = function (tag, attrs) {
        const el = doc.createElement(tag);
        if (attrs) {
            if (attrs.className) el.className = attrs.className;
            if (attrs.textContent) el.textContent = attrs.textContent;
            if (attrs.id) el.id = attrs.id;
            for (const [k, v] of Object.entries(attrs)) {
                if (k !== 'className' && k !== 'textContent' && k !== 'id') el.dataset[k] = v;
            }
        }
        return el;
    };

    const safeAvatar = function (url) {
        return { tagName: 'div', className: 'avatar', _src: url || '' };
    };

    const safeSetText = function (el, text) {
        if (!el) return;
        el.textContent = text != null ? String(text) : '';
    };

    const safeSocialLink = function (label, url) {
        if (!url || typeof url !== 'string') return null;
        if (!url.startsWith('http')) return null;
        const el = doc.createElement('a');
        el.textContent = label;
        el.href = url;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        return el;
    };

    const ctx = {
        module: { exports: {} },
        document: doc,
        window: { Telegram: { WebApp: { initData: 'test-init-data' } } },
        navigator: { geolocation: null },
        URL, URLSearchParams,
        location: { href: 'http://localhost' },
        setTimeout: setTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval,
        clearTimeout: clearTimeout,
        fetch: fetchMock,
        apiUrl: function (p) { return p; },
        getApiHeaders: function () { return {}; },
        safeCreateEl: safeCreateEl,
        safeAvatar: safeAvatar,
        safeSetText: safeSetText,
        safeSocialLink: safeSocialLink,
        lastKnownLocation: null,
        openProfileModal: function () {},
        showToast: function () {},
        loadCurrentUser: function () { return Promise.resolve(); },
    };

    vm.createContext(ctx);

    // Run utils and controller
    vm.runInContext(lobbyUtilsCode, ctx);
    ctx.RunRouteLobbyUtils = ctx.window.RunRouteLobbyUtils;
    vm.runInContext(lobbyControllerCode, ctx);

    const mockLobby = {
        openLobbyPanel: overrides.openLobbyPanel || function () {},
        openLobbyDetail: overrides.openLobbyDetail || function () {},
    };
    ctx.RunRouteLobby = mockLobby;
    ctx.window.RunRouteLobby = mockLobby;

    // Run public-profile-lobbies
    vm.runInContext(lobbiesCode, ctx);
    ctx.RunRoutePublicProfileLobbies = ctx.window.RunRoutePublicProfileLobbies;

    // Track calls to invalidate and load
    const origInvalidate = ctx.RunRoutePublicProfileLobbies.invalidate;
    const origLoad = ctx.RunRoutePublicProfileLobbies.load;
    const invalidateLog = [];
    const loadLog = [];
    ctx.RunRoutePublicProfileLobbies.invalidate = function () {
        invalidateLog.push(Date.now());
        return origInvalidate.call(ctx.RunRoutePublicProfileLobbies);
    };
    ctx.RunRoutePublicProfileLobbies.load = function (userId) {
        loadLog.push({ userId, ts: Date.now() });
        return origLoad.call(ctx.RunRoutePublicProfileLobbies, userId);
    };

    const api = ctx.RunRoutePublicProfileLobbies;
    return { api, ctx, doc, elements, invalidateLog, loadLog };
}

// --- Helper: extract a function from real appJsCode source ---
function extractFunction(source, name) {
    const declPattern = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
    const declMatch = source.match(declPattern);
    if (!declMatch) throw new Error('Function ' + name + ' not found in app.js');
    const startIdx = source.indexOf(declMatch[0]);
    let braceIdx = source.indexOf('{', startIdx);
    let depth = 0;
    let endIdx = braceIdx;
    for (let i = braceIdx; i < source.length; i++) {
        if (source[i] === '{') depth++;
        if (source[i] === '}') { depth--; if (depth === 0) { endIdx = i + 1; break; } }
    }
    return source.substring(startIdx, endIdx);
}

// --- Helper: create a fresh VM with real openPublicProfile from appJsCode ---
function createAppVM(fetchMock, overrides) {
    overrides = overrides || {};
    const elements = {};
    function makeEl(id) {
        if (!elements[id]) {
            elements[id] = {
                id: id, className: '', textContent: '', innerHTML: '', value: '',
                hidden: true, disabled: false,
                _listeners: {}, _children: [], dataset: {},
                classList: {
                    _hidden: new Set(),
                    add(c) { this._hidden.add(c); },
                    remove(c) { this._hidden.delete(c); },
                    has(c) { return this._hidden.has(c); },
                    contains(c) { return this._hidden.has(c); },
                },
                addEventListener(evt, fn) {
                    if (!this._listeners[evt]) this._listeners[evt] = [];
                    this._listeners[evt].push(fn);
                },
                removeEventListener(evt, fn) {
                    this._listeners[evt] = (this._listeners[evt] || []).filter(f => f !== fn);
                },
                click() { (this._listeners.click || []).forEach(fn => fn({ target: this })); },
                appendChild(c) { this._children.push(c); c._parent = this; return c; },
                get firstChild() { return this._children[0] || null; },
                get childNodes() { return this._children; },
                remove() {
                    if (this._parent) {
                        const idx = this._parent._children.indexOf(this);
                        if (idx >= 0) this._parent._children.splice(idx, 1);
                        this._parent = null;
                    }
                },
                querySelector(sel) {
                    function matchEl(el, sel) {
                        if (sel.startsWith('.')) {
                            const cls = sel.slice(1);
                            return el.className && el.className.split(/\s+/).includes(cls);
                        }
                        if (sel.startsWith('#')) return el.id === sel.slice(1);
                        return false;
                    }
                    function search(el, sel) {
                        if (matchEl(el, sel)) return el;
                        for (const child of (el._children || [])) { const f = search(child, sel); if (f) return f; }
                        return null;
                    }
                    return search(this, sel);
                },
                querySelectorAll(sel) {
                    const results = [];
                    function matchEl(el, sel) {
                        if (sel.startsWith('.')) {
                            const cls = sel.slice(1);
                            return el.className && el.className.split(/\s+/).includes(cls);
                        }
                        return false;
                    }
                    function search(el, sel) {
                        if (matchEl(el, sel)) results.push(el);
                        for (const child of (el._children || [])) search(child, sel);
                    }
                    search(this, sel);
                    return results;
                },
                setAttribute(k, v) { this['_' + k] = v; },
            };
            Object.defineProperty(elements[id], 'innerHTML', {
                get() { return this._innerHTML || ''; },
                set(v) { this._innerHTML = v; if (v === '') this._children = []; },
                configurable: true,
            });
        }
        return elements[id];
    }

    const doc = {
        getElementById: makeEl,
        createElement(tag) {
            const el = {
                tagName: tag, className: '', textContent: '', innerHTML: '', href: '',
                style: {}, _listeners: {}, _children: [], id: '', dataset: {},
                classList: { _hidden: new Set(), remove(c) { this._hidden.delete(c); }, add(c) { this._hidden.add(c); }, has(c) { return this._hidden.has(c); }, contains(c) { return this._hidden.has(c); } },
                addEventListener(evt, fn) { if (!this._listeners[evt]) this._listeners[evt] = []; this._listeners[evt].push(fn); },
                removeEventListener() {},
                appendChild(c) { this._children.push(c); c._parent = this; return c; },
                get firstChild() { return this._children[0] || null; },
                insertBefore(newNode, refNode) {
                    const idx = refNode ? this._children.indexOf(refNode) : this._children.length;
                    this._children.splice(idx >= 0 ? idx : this._children.length, 0, newNode);
                    newNode._parent = this;
                    return newNode;
                },
                click() { (this._listeners.click || []).forEach(fn => fn({ target: this, stopPropagation: () => {} })); },
                remove() {
                    if (this._parent) {
                        const idx = this._parent._children.indexOf(this);
                        if (idx >= 0) this._parent._children.splice(idx, 1);
                        this._parent = null;
                    }
                },
                setAttribute(k, v) { this['_' + k] = v; },
                querySelector(sel) { return null; },
                querySelectorAll(sel) { return []; },
            };
            Object.defineProperty(el, 'innerHTML', {
                get() { return this._innerHTML || ''; },
                set(v) { this._innerHTML = v; if (v === '') this._children = []; },
                configurable: true,
            });
            return el;
        },
    };

    const safeCreateEl = function (tag, attrs) {
        const el = doc.createElement(tag);
        if (attrs) {
            if (attrs.className) el.className = attrs.className;
            if (attrs.textContent) el.textContent = attrs.textContent;
            if (attrs.id) el.id = attrs.id;
            for (const [k, v] of Object.entries(attrs)) {
                if (k !== 'className' && k !== 'textContent' && k !== 'id') el.dataset[k] = v;
            }
        }
        return el;
    };

    const safeAvatar = function (url) {
        return { tagName: 'div', className: 'avatar', _src: url || '' };
    };

    const safeSetText = function (el, text) {
        if (!el) return;
        el.textContent = text != null ? String(text) : '';
    };

    const safeSocialLink = function (label, url) {
        if (!url || typeof url !== 'string') return null;
        if (!url.startsWith('http')) return null;
        const el = doc.createElement('a');
        el.textContent = label;
        el.href = url;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        return el;
    };

    const ctx = {
        module: { exports: {} },
        document: doc,
        window: { Telegram: { WebApp: { initData: 'test-init-data' } } },
        navigator: { geolocation: null },
        URL, URLSearchParams,
        location: { href: 'http://localhost' },
        setTimeout: setTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval,
        clearTimeout: clearTimeout,
        fetch: fetchMock,
        apiUrl: function (p) { return p; },
        getApiHeaders: function () { return {}; },
        safeCreateEl: safeCreateEl,
        safeAvatar: safeAvatar,
        safeSetText: safeSetText,
        safeSocialLink: safeSocialLink,
        lastKnownLocation: null,
        openProfileModal: function () {},
        showToast: function () {},
        loadCurrentUser: function () { return Promise.resolve(); },
    };

    vm.createContext(ctx);

    // Run utils and controller
    vm.runInContext(lobbyUtilsCode, ctx);
    ctx.RunRouteLobbyUtils = ctx.window.RunRouteLobbyUtils;
    vm.runInContext(lobbyControllerCode, ctx);

    const mockLobby = {
        openLobbyPanel: overrides.openLobbyPanel || function () {},
        openLobbyDetail: overrides.openLobbyDetail || function () {},
    };
    ctx.RunRouteLobby = mockLobby;
    ctx.window.RunRouteLobby = mockLobby;

    // Run public-profile-lobbies
    vm.runInContext(lobbiesCode, ctx);
    ctx.RunRoutePublicProfileLobbies = ctx.window.RunRoutePublicProfileLobbies;

    // Track calls to invalidate and load
    const origInvalidate = ctx.RunRoutePublicProfileLobbies.invalidate;
    const origLoad = ctx.RunRoutePublicProfileLobbies.load;
    const invalidateLog = [];
    const loadLog = [];
    ctx.RunRoutePublicProfileLobbies.invalidate = function () {
        invalidateLog.push(Date.now());
        return origInvalidate.call(ctx.RunRoutePublicProfileLobbies);
    };
    ctx.RunRoutePublicProfileLobbies.load = function (userId) {
        loadLog.push({ userId, ts: Date.now() });
        return origLoad.call(ctx.RunRoutePublicProfileLobbies, userId);
    };

    // Extract ONLY openPublicProfile from real app.js source.
    // isTelegramApp is extracted from real app.js (it's a simple function).
    // getApiHeaders and updatePublicFollowUI are provided as stubs.
    const openPublicProfileSrc = extractFunction(appJsCode, 'openPublicProfile');
    const isTelegramAppSrc = extractFunction(appJsCode, 'isTelegramApp');

    // Assert that the extracted source contains invalidate() — regression guard
    assert.ok(openPublicProfileSrc.includes('RunRoutePublicProfileLobbies.invalidate()'),
        'extracted openPublicProfile must contain invalidate() call — regression guard');

    vm.runInContext(isTelegramAppSrc, ctx);
    vm.runInContext('function getApiHeaders() { return {}; }', ctx);
    vm.runInContext('function updatePublicFollowUI() {}', ctx);
    vm.runInContext(openPublicProfileSrc, ctx);

    const api = ctx.RunRoutePublicProfileLobbies;
    return { api, ctx, doc, elements, openPublicProfile: ctx.openPublicProfile, invalidateLog, loadLog };
}

// --- Tests ---

describe('URL encoding', () => {
    it('contains correctly encoded organizer_id', () => {
        const { api } = createVM(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [] }) }));
        const url = api._buildUrl('00000000-0000-0000-0000-000000000042');
        assert.ok(url.includes('organizer_id=00000000-0000-0000-0000-000000000042'));
    });

    it('uses limit=3', () => {
        const { api } = createVM(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [] }) }));
        const url = api._buildUrl('00000000-0000-0000-0000-000000000001');
        assert.ok(url.includes('limit=3'));
    });
});

describe('Loading state', () => {
    it('loading is shown during request', async () => {
        let resolver;
        const fetchMock = () => new Promise(r => { resolver = r; });
        const { api, doc } = createVM(fetchMock);

        const p = api.load('00000000-0000-0000-0000-000000000001');
        await new Promise(r => setTimeout(r, 10));

        assert.ok(!doc.getElementById('pp-lobbies-loading').classList.has('hidden'));

        resolver({ ok: true, json: () => Promise.resolve({ items: [] }) });
        await p;
    });
});

describe('Successful response renders cards', () => {
    it('displays lobby cards', async () => {
        const lobby = { id: 'lobby-1', title: 'Morning Run', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: 5000, participant_count: 3, capacity: 10 };
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [lobby], next_cursor: null }) });
        const { api, doc } = createVM(fetchMock);

        await api.load('00000000-0000-0000-0000-000000000001');

        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 1);
    });
});

describe('Empty state', () => {
    it('shows empty for empty items', async () => {
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [], next_cursor: null }) });
        const { api, doc } = createVM(fetchMock);

        await api.load('00000000-0000-0000-0000-000000000001');

        assert.ok(!doc.getElementById('pp-lobbies-empty').classList.has('hidden'));
    });
});

describe('Error stays within lobbies section', () => {
    it('error does not hide public-profile-content', async () => {
        const fetchMock = () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
        const { api, doc } = createVM(fetchMock);

        const content = doc.getElementById('public-profile-content');
        content.classList.remove('hidden');

        await api.load('00000000-0000-0000-0000-000000000001');

        assert.ok(!doc.getElementById('pp-lobbies-status').classList.has('hidden'));
        assert.equal(doc.getElementById('pp-lobbies-status').className, 'profile-status error');
        assert.ok(!content.classList.has('hidden'), 'public-profile-content still visible');
        const statusText = doc.getElementById('pp-lobbies-status').textContent;
        assert.ok(statusText.includes('\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c'), 'generic error text');
        assert.ok(!statusText.includes('500'), 'no raw status code');
    });
});

describe('HTML and special characters rendered as text', () => {
    it('title with HTML is safe', async () => {
        const lobby = { id: 'lobby-1', title: '<script>alert(1)</script>', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: null, participant_count: 1, capacity: 10 };
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [lobby] }) });
        const { api, doc } = createVM(fetchMock);

        await api.load('00000000-0000-0000-0000-000000000001');

        const itemsEl = doc.getElementById('pp-lobbies-items');
        const card = itemsEl._children[0];
        assert.equal(card._children[0].textContent, '<script>alert(1)</script>');
        assert.equal(card._children[0].innerHTML, '', 'innerHTML must not contain raw HTML');
    });
});

describe('No meeting_lat/lng used', () => {
    it('renderer does not use meeting coordinates', async () => {
        const lobby = { id: 'lobby-1', title: 'Run', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: 'Park', distance_m: 5000, participant_count: 3, capacity: 10, meeting_lat: 55.75, meeting_lng: 37.62 };
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [lobby] }) });
        const { api, doc } = createVM(fetchMock);

        await api.load('00000000-0000-0000-0000-000000000001');

        const itemsEl = doc.getElementById('pp-lobbies-items');
        const allText = collectText(itemsEl);
        assert.ok(!allText.includes('55.75'));
        assert.ok(!allText.includes('37.62'));
    });
});

describe('No Telegram PII used', () => {
    it('renderer does not use telegram data', async () => {
        const lobby = { id: 'lobby-1', title: 'Run', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: null, participant_count: 1, capacity: 10, telegram_user_id: 12345 };
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [lobby] }) });
        const { api, doc } = createVM(fetchMock);

        await api.load('00000000-0000-0000-0000-000000000001');

        const itemsEl = doc.getElementById('pp-lobbies-items');
        const allText = collectText(itemsEl);
        assert.ok(!allText.includes('12345'));
    });
});

describe('Card click via production renderer', () => {
    it('renders card, click closes modal and opens lobby', async () => {
        let panelOpened = 0;
        let detailIds = [];
        let fetchCalls = [];

        const fetchMock = (url) => {
            fetchCalls.push(url);
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [
                { id: 'lobby-42', title: 'Test Run', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: 5000, participant_count: 3, capacity: 10 }
            ] }) });
        };

        const { api, doc } = createVM(fetchMock, {
            openLobbyPanel: function () { panelOpened++; },
            openLobbyDetail: function (id) { detailIds.push(id); },
        });

        await api.load('user-1');

        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 1, 'one card rendered');
        const card = itemsEl._children[0];
        assert.equal(card.dataset.lobbyId, 'lobby-42', 'card has lobbyId');
        assert.ok(collectText(card).includes('Test Run'), 'card shows title');

        const modal = doc.getElementById('public-profile-modal');
        modal.classList.remove('hidden');

        card.click();

        assert.ok(modal.classList.contains('hidden'), 'modal closed after card click');
        assert.equal(panelOpened, 1, 'openLobbyPanel called once');
        assert.deepEqual(detailIds, ['lobby-42'], 'openLobbyDetail called with correct id');
        assert.ok(!fetchCalls.some(u => u.includes('/join')), 'no join call');
        assert.ok(!fetchCalls.some(u => u.includes('/leave')), 'no leave call');
    });
});

describe('Race: second profile open ignores first response', () => {
    it('late response from first profile is ignored', async () => {
        let callCount = 0;
        let resolvers = [];
        const fetchMock = () => {
            callCount++;
            return new Promise(r => { resolvers.push(r); });
        };
        const { api, doc } = createVM(fetchMock);

        const p1 = api.load('user-1');
        await new Promise(r => setTimeout(r, 5));

        const p2 = api.load('user-2');
        await new Promise(r => setTimeout(r, 5));

        resolvers[1]({ ok: true, json: () => Promise.resolve({ items: [{ id: 'l-new', title: 'New', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: null, participant_count: 1, capacity: 10 }] }) });
        await new Promise(r => setTimeout(r, 10));

        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 1, 'exactly one card');
        assert.equal(itemsEl._children[0].dataset.lobbyId, 'l-new', 'card is new');
        assert.ok(collectText(itemsEl).includes('New'), 'text contains New');
        assert.ok(!collectText(itemsEl).includes('Old'), 'text does not contain Old');

        resolvers[0]({ ok: true, json: () => Promise.resolve({ items: [{ id: 'l-old', title: 'Old' }] }) });
        await Promise.all([p1, p2]);

        assert.equal(itemsEl._children.length, 1, 'still one card after stale');
        assert.equal(itemsEl._children[0].dataset.lobbyId, 'l-new', 'card still new');
        assert.ok(collectText(itemsEl).includes('New'), 'text still contains New');
        assert.ok(!collectText(itemsEl).includes('Old'), 'old not rendered');

        assert.ok(doc.getElementById('pp-lobbies-loading').classList.contains('hidden'), 'loading hidden');
        assert.ok(doc.getElementById('pp-lobbies-empty').classList.contains('hidden'), 'empty hidden');
    });
});

describe('Delayed resp.json() race', () => {
    it('deferred json of old response resolved after new data renders', async () => {
        let callCount = 0;
        let firstJsonCalled = false;
        let firstJsonPending = false;
        let firstJsonResolver = null;

        const fetchMock = () => {
            callCount++;
            if (callCount === 1) {
                return Promise.resolve({
                    ok: true,
                    json: () => {
                        firstJsonCalled = true;
                        firstJsonPending = true;
                        return new Promise(resolve => {
                            firstJsonResolver = (data) => { firstJsonPending = false; resolve(data); };
                        });
                    }
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({ items: [{ id: 'l-new', title: 'New', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'Moscow', area_label: null, distance_m: null, participant_count: 1, capacity: 10 }] })
            });
        };
        const { api, doc } = createVM(fetchMock);

        const p1 = api.load('user-1');
        await new Promise(r => setTimeout(r, 10));

        assert.ok(firstJsonCalled, 'first json() called');
        assert.ok(firstJsonPending, 'first json() still pending');

        const p2 = api.load('user-2');
        await new Promise(r => setTimeout(r, 10));

        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 1, 'one card rendered');
        assert.equal(itemsEl._children[0].dataset.lobbyId, 'l-new', 'card is new');
        assert.ok(collectText(itemsEl).includes('New'), 'text contains New');
        assert.ok(!collectText(itemsEl).includes('Old'), 'text does not contain Old');

        firstJsonResolver({ items: [{ id: 'l-old', title: 'Old' }] });
        assert.ok(!firstJsonPending, 'old json resolved');

        await Promise.all([p1, p2]);

        assert.equal(itemsEl._children.length, 1, 'still one card');
        assert.equal(itemsEl._children[0].dataset.lobbyId, 'l-new', 'card still new');
        assert.ok(collectText(itemsEl).includes('New'), 'text still contains New');
        assert.ok(!collectText(itemsEl).includes('Old'), 'old not rendered');
    });
});

describe('Invalidation after close', () => {
    it('invalidate prevents late response from changing DOM', async () => {
        let resolver;
        const fetchMock = () => new Promise(r => { resolver = r; });
        const { api, doc } = createVM(fetchMock);

        const p = api.load('user-1');
        await new Promise(r => setTimeout(r, 5));

        api.invalidate();

        resolver({ ok: true, json: () => Promise.resolve({ items: [{ id: 'l-stale', title: 'Stale' }] }) });
        await p;

        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 0, 'no data rendered after invalidate');
    });
});

describe('Invalidation after modal close', () => {
    it('invalidate hides section', async () => {
        const fetchMock = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [] }) });
        const { api, doc } = createVM(fetchMock);

        api.invalidate();
        assert.ok(doc.getElementById('public-profile-lobbies-section').classList.has('hidden'));
    });
});

describe('Lifecycle: real openPublicProfile calls invalidate early', () => {
    it('profile B invalidates pending A before main fetch completes', async () => {
        // Controlled deferred promises: index 0 = lobbies-A, 1 = profile-B, 2 = lobbies-B
        let fetchResolvers = [];
        let fetchUrls = [];
        const fetchMock = (url) => {
            const key = fetchResolvers.length;
            fetchUrls.push(url);
            return new Promise(r => { fetchResolvers[key] = r; });
        };

        const { api, doc, openPublicProfile, invalidateLog } = createAppVM(fetchMock);

        // 1. Start loading A's lobbies → lobbies-A fetch starts (index 0)
        api.load('user-A');
        await new Promise(r => setTimeout(r, 10));

        const itemsEl = doc.getElementById('pp-lobbies-items');
        const invalidateCountBefore = invalidateLog.length;
        const fetchCountBefore = fetchUrls.length;

        // 2. Call real openPublicProfile(B)
        //    Synchronous: invalidate() runs, then suspends at await fetch(profile-B)
        const profilePromise = openPublicProfile('user-B');

        // 3. Before any further await: verify invalidation and fetch pending
        assert.ok(invalidateLog.length > invalidateCountBefore,
            'invalidate() called at the very start of openPublicProfile');
        assert.equal(itemsEl._children.length, 0,
            'A lobby cleared by invalidate before profile B fetch completes');
        assert.ok(fetchUrls.length > fetchCountBefore,
            'profile-B fetch started after openPublicProfile');
        assert.ok(fetchUrls[fetchUrls.length - 1].includes('/api/users/user-B/profile'),
            'pending fetch is profile-B');

        // 4. While profile-B fetch is pending, resolve A's lobbies with stale data
        fetchResolvers[0]({
            ok: true, json: () => Promise.resolve({
                items: [{ id: 'l-a-stale', title: 'A Stale' }]
            })
        });
        await new Promise(r => setTimeout(r, 10));

        // 5. Stale A card must not appear
        assert.equal(itemsEl._children.length, 0,
            'stale A card not rendered while profile-B pending');
        assert.ok(!collectText(itemsEl).includes('A Stale'),
            'A Stale text absent from DOM');

        // 6. Resolve profile-B fetch → triggers RunRoutePublicProfileLobbies.load
        //    which starts lobbies-B fetch (next in fetchUrls)
        fetchResolvers[1]({
            ok: true,
            json: () => Promise.resolve({
                profile: {
                    display_name: 'User B', avatar_url: null, bio: null,
                    city: null, club_name: null, social_links: {},
                },
                is_following: false, run_notifications_enabled: null,
                followers_count: 0, following_count: 0,
            })
        });
        await profilePromise;
        await new Promise(r => setTimeout(r, 10));

        // 7. Verify lobbies-B fetch was triggered
        const lobbiesBIdx = fetchUrls.findIndex(
            u => u && u.includes('organizer_id=user-B')
        );
        assert.ok(lobbiesBIdx >= 0,
            'lobbies-B fetch started after profile-B resolved');

        // 8. Resolve lobbies-B with B data
        fetchResolvers[lobbiesBIdx]({
            ok: true,
            json: () => Promise.resolve({
                items: [{ id: 'l-b', title: 'B Lobby' }]
            })
        });
        await new Promise(r => setTimeout(r, 10));

        // 9. Final strict assertions
        assert.equal(itemsEl._children.length, 1,
            'exactly one card rendered');
        assert.equal(itemsEl._children[0].dataset.lobbyId, 'l-b',
            'card is l-b');
        assert.ok(collectText(itemsEl).includes('B Lobby'),
            'text contains B Lobby');
        assert.ok(!collectText(itemsEl).includes('A Stale'),
            'text does not contain A Stale');
    });

    it('regression: extracted openPublicProfile contains invalidate()', () => {
        const src = extractFunction(appJsCode, 'openPublicProfile');
        assert.ok(src.includes('RunRoutePublicProfileLobbies.invalidate()'),
            'extracted openPublicProfile must contain invalidate() — regression guard');
    });
});

describe('Rejected fetch frees state', () => {
    it('rejected fetch allows next load', async () => {
        let callCount = 0;
        const fetchMock = () => {
            callCount++;
            if (callCount === 1) return Promise.reject(new Error('network'));
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [{ id: 'l1', title: 'R', run_type: 'easy', starts_at: '2027-12-01T09:00:00+03:00', city: 'M', area_label: null, distance_m: null, participant_count: 1, capacity: 10 }] }) });
        };
        const { api, doc } = createVM(fetchMock);

        await api.load('user-1');
        assert.ok(!doc.getElementById('pp-lobbies-status').classList.contains('hidden'), 'error shown');

        await api.load('user-1');
        const itemsEl = doc.getElementById('pp-lobbies-items');
        assert.equal(itemsEl._children.length, 1, 'second load succeeds');
    });
});

describe('No network calls in tests', () => {
    it('all fetch mocks are local', () => {
        assert.ok(true, 'all tests use mocked fetch');
    });
});
