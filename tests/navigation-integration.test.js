const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Navigation = require('../mini-app/navigation-session.js');
const CalendarUtils = require('../mini-app/calendar-utils.js');
const Tracking = require('../mini-app/tracking-session.js');

function element(id = '') {
    const classes = new Set(['hidden']);
    return {
        id,
        textContent: '',
        innerHTML: '',
        disabled: false,
        value: '',
        dataset: {},
        style: {},
        children: [],
        className: '',
        classList: {
            add(...names) { names.forEach(name => classes.add(name)); },
            remove(...names) { names.forEach(name => classes.delete(name)); },
            contains(name) { return classes.has(name); },
            toggle(name, force) {
                const enabled = force === undefined ? !classes.has(name) : force;
                if (enabled) classes.add(name);
                else classes.delete(name);
                return enabled;
            }
        },
        addEventListener() {},
        removeEventListener() {},
        appendChild(child) { this.children.push(child); return child; },
        querySelector() { return null; },
        closest() { return this; },
        scrollIntoView() {},
        focus() {},
        select() {}
    };
}

function noOpModule() {
    return new Proxy({}, {
        get() {
            return (...args) => args[0] || null;
        }
    });
}

function loadApp() {
    const elements = new Map();
    const getElement = id => {
        if (!elements.has(id)) elements.set(id, element(id));
        return elements.get(id);
    };
    const document = {
        visibilityState: 'visible',
        body: element('body'),
        getElementById: getElement,
        querySelector() { return element('query'); },
        querySelectorAll() { return []; },
        createElement: tag => element(tag),
        addEventListener() {},
        execCommand() { return true; }
    };
    const layers = [];
    const layer = kind => (...args) => {
        const value = {
            kind,
            args,
            addTo() { return this; },
            on() { return this; },
            bindTooltip() { return this; },
            setLatLng(latlng) { this.latlng = latlng; return this; },
            setIcon(icon) { this.icon = icon; return this; }
        };
        layers.push(value);
        return value;
    };
    const context = {
        console: { log() {}, warn() {}, error() {} },
        document,
        navigator: {
            geolocation: { watchPosition() { return 1; }, clearWatch() {} },
            wakeLock: null,
            clipboard: null
        },
        location: { href: 'https://example.test/' },
        alert() {},
        confirm() { return true; },
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        requestAnimationFrame: callback => callback(),
        setTimeout: callback => { callback(); return 1; },
        clearTimeout() {},
        setInterval() { return 1; },
        clearInterval() {},
        Date,
        Math,
        JSON,
        URL,
        Blob,
        File: globalThis.File || class File {},
        FormData: globalThis.FormData || class FormData {},
        AbortController,
        structuredClone,
        API_BASE_URL: '',
        apiUrl: value => value,
        RunRouteNavigation: Navigation,
        RunRouteTracking: Tracking,
        RunRouteLobby: noOpModule(),
        RunRouteRunners: noOpModule(),
        L: {
            polyline: layer('polyline'),
            layerGroup: layer('layerGroup'),
            circleMarker: layer('circleMarker'),
            marker: layer('marker'),
            divIcon: options => options,
            latLngBounds: points => points,
            DomEvent: { stop() {} }
        }
    };
    context.window = context;
    context.globalThis = context;
    context.window.addEventListener = () => {};
    context.window.Telegram = {
        WebApp: {
            initData: 'test-init-data',
            ready() {},
            expand() {},
            HapticFeedback: { notificationOccurred() {} }
        }
    };
    context.Telegram = context.window.Telegram;
    for (const name of [
        'RunRouteUtils',
        'RunRoutePaceUtils',
        'RunRouteModeUtils',
        'RunRoutePublicProfileUtils'
    ]) {
        context.window[name] = noOpModule();
    }
    context.window.RunRouteCalendarUtils = CalendarUtils;

    vm.createContext(context);
    const source = fs.readFileSync(
        path.join(__dirname, '../mini-app/app.js'),
        'utf8'
    );
    vm.runInContext(source, context, { filename: 'mini-app/app.js' });
    return {
        context,
        elements,
        layers,
        api: context.RunRouteAppNavigation,
        evaluate(sourceText) {
            return vm.runInContext(sourceText, context);
        }
    };
}

function autoRoute() {
    return {
        points: [
            { lat: 55, lng: 37 },
            { lat: 55.001, lng: 37.001 }
        ],
        distance_km: 0.13,
        accuracy: 0,
        gpx: '<gpx/>'
    };
}

test('production exposes navigation handlers and starts auto snapshot once', async () => {
    const app = loadApp();
    const starts = [];
    let releaseStart;
    const controller = {
        session: null,
        start(options) {
            starts.push(structuredClone(options));
            return new Promise(resolve => {
                releaseStart = () => {
                    this.session = { status: 'active', navigation: options.navigation };
                    resolve(this.session);
                };
            });
        }
    };
    app.context.__controller = controller;
    app.context.__route = autoRoute();
    app.evaluate('trackingController = __controller; currentRoute = __route; routeMode = "auto";');

    assert.ok(app.api);
    const first = app.api.startNavigationSession();
    const second = app.api.startNavigationSession();
    assert.equal(starts.length, 1);
    releaseStart();
    await Promise.all([first, second]);

    assert.equal(starts[0].navigation.route.source, 'auto');
    assert.equal(starts[0].navigation.route.savedRouteId, null);
    assert.deepEqual(
        JSON.parse(JSON.stringify(starts[0].navigation.route.points)),
        autoRoute().points
    );
    assert.equal(app.evaluate('routeMode'), 'track');
});

test('production free tracking starts with navigation null', async () => {
    const app = loadApp();
    const starts = [];
    const controller = {
        session: null,
        async start(options) {
            starts.push(options);
            this.session = { status: 'active', navigation: null };
            return this.session;
        }
    };
    app.context.__controller = controller;
    app.evaluate('trackingController = __controller;');

    await app.api.startFreeTracking();

    assert.equal(starts.length, 1);
    assert.equal(starts[0].navigation, null);
});

test('unfinished session opens recovery without creating a new start', async () => {
    const app = loadApp();
    let starts = 0;
    const session = activeNavigationSession();
    const controller = {
        session,
        async start() { starts += 1; }
    };
    app.context.__controller = controller;
    app.context.__route = autoRoute();
    app.evaluate('trackingController = __controller; currentRoute = __route; routeMode = "auto";');

    await app.api.startNavigationSession();

    assert.equal(starts, 0);
    assert.equal(
        app.elements.get('tracking-recovery-modal').classList.contains('hidden'),
        false
    );
});

test('production starts a manual planned route', async () => {
    const app = loadApp();
    const starts = [];
    const controller = {
        session: null,
        async start(options) {
            starts.push(structuredClone(options));
            this.session = { status: 'active', navigation: options.navigation };
            return this.session;
        }
    };
    app.context.__controller = controller;
    app.context.__route = autoRoute();
    app.evaluate('trackingController = __controller; currentRoute = __route; routeMode = "manual";');

    await app.api.startNavigationSession();

    assert.equal(starts[0].navigation.route.source, 'manual');
    assert.equal(starts[0].navigation.route.name, 'Ручной маршрут');
});

test('production loads and starts a saved route with immutable identity', async () => {
    const app = loadApp();
    const starts = [];
    const detail = {
        id: 'saved-42',
        name: 'Вечерний круг',
        route_mode: 'manual',
        distance_m: 130,
        points: [
            { lat: 55, lng: 37 },
            { lat: 55.001, lng: 37.001 }
        ]
    };
    const controller = {
        session: null,
        async start(options) {
            starts.push(structuredClone(options));
            this.session = { status: 'active', navigation: options.navigation };
            return this.session;
        }
    };
    app.context.__controller = controller;
    app.context.__map = {
        invalidateSize() {},
        removeLayer() {},
        fitBounds() {},
        setView() {},
        getZoom() { return 13; }
    };
    app.context.fetch = async () => ({ ok: true, json: async () => detail });
    app.evaluate('trackingController = __controller; map = __map;');

    await app.api.startSavedRouteNavigation('saved-42');

    assert.equal(starts.length, 1);
    const saved = starts[0].navigation.route;
    assert.equal(saved.source, 'saved');
    assert.equal(saved.savedRouteId, 'saved-42');
    assert.equal(saved.name, 'Вечерний круг');
    assert.deepEqual(
        JSON.parse(JSON.stringify(saved.points)),
        detail.points
    );
    detail.points[0].lat = 0;
    assert.equal(saved.points[0].lat, 55);
});

test('saved route card keeps Open and adds Start action', () => {
    const app = loadApp();
    app.context.__routes = [{
        id: 'saved-42',
        name: 'Route',
        route_mode: 'auto',
        distance_m: 5000,
        created_at: '2026-08-06T10:00:00Z',
        points_count: 20
    }];
    app.evaluate('calRoutes = __routes;');

    app.api.renderSavedRoutes();

    const list = app.elements.get('cal-routes-list');
    const card = list.children[0];
    const actions = card.children.at(-1);
    assert.deepEqual(
        actions.children.slice(0, 2).map(button => button.textContent),
        ['Открыть', 'Начать']
    );
});

test('opening another saved route is blocked by an unfinished session', async () => {
    const app = loadApp();
    let fetches = 0;
    const session = activeNavigationSession();
    app.context.__controller = { session };
    app.context.fetch = async () => {
        fetches += 1;
        return { ok: true, json: async () => ({}) };
    };
    app.evaluate('trackingController = __controller;');

    await app.api.openSavedRoute('other-route');

    assert.equal(fetches, 0);
    assert.equal(
        app.elements.get('tracking-recovery-modal').classList.contains('hidden'),
        false
    );
});

test('navigation module loads before tracking and app scripts', () => {
    const html = fs.readFileSync(
        path.join(__dirname, '../mini-app/index.html'),
        'utf8'
    );
    const navigationIndex = html.indexOf('src="navigation-session.js"');
    const trackingIndex = html.indexOf('src="tracking-session.js"');
    const appIndex = html.indexOf('src="app.js"');
    assert.ok(navigationIndex >= 0);
    assert.ok(navigationIndex < trackingIndex);
    assert.ok(trackingIndex < appIndex);
});

function activeNavigationSession(status = 'on_route') {
    const navigation = plannedNavigationForApp();
    navigation.status = status;
    navigation.progressM = 64;
    navigation.remainingM = 64;
    navigation.distanceFromRouteM = status === 'off_route' ? 90 : 5;
    navigation.completedAt = status === 'completed' ? 9000 : null;
    return {
        version: 2,
        id: 'session',
        status: 'active',
        startedAt: 1000,
        pausedAt: null,
        totalPausedMs: 0,
        lastAcceptedAt: 8000,
        interruptedAt: null,
        segments: [
            [
                { lat: 55, lng: 37, accuracy: 5, timestamp: 2000 },
                { lat: 55.0002, lng: 37.0002, accuracy: 5, timestamp: 3000 }
            ],
            [
                { lat: 56, lng: 38, accuracy: 5, timestamp: 7000 },
                { lat: 56.0002, lng: 38.0002, accuracy: 5, timestamp: 8000 }
            ]
        ],
        currentSegmentIndex: 1,
        lastValidPoint: { lat: 56.0002, lng: 38.0002, accuracy: 5, timestamp: 8000 },
        updatedAt: 8000,
        interruptionCount: 1,
        navigation
    };
}

function plannedNavigationForApp() {
    return JSON.parse(JSON.stringify(Navigation.createNavigationState({
        source: 'saved',
        savedRouteId: 'saved-42',
        name: '<img src=x onerror=alert(1)>',
        points: [
            { lat: 55, lng: 37 },
            { lat: 55.001, lng: 37.001 }
        ],
        distanceKm: 0.13
    })));
}

function memoryStore() {
    let value = null;
    return {
        async load() { return value ? structuredClone(value) : null; },
        async save(session) { value = structuredClone(session); },
        async clear() { value = null; }
    };
}

function controlledGeolocation() {
    let success = null;
    return {
        watches: 0,
        watchPosition(callback) {
            success = callback;
            this.watches += 1;
            return this.watches;
        },
        clearWatch() { success = null; },
        emit(lat, lng, accuracy, timestamp) {
            success({
                coords: { latitude: lat, longitude: lng, accuracy },
                timestamp
            });
        }
    };
}

test('production renders planned route and each GPS segment separately', () => {
    const app = loadApp();
    const session = activeNavigationSession();
    app.context.__session = session;
    app.context.__controller = { session };
    app.context.__map = {
        removeLayer() {},
        fitBounds() {},
        setView() {},
        getZoom() { return 13; }
    };
    app.evaluate('map = __map; trackingController = __controller;');

    app.api.renderTrackingSession(session);

    const polylines = app.layers.filter(item => item.kind === 'polyline');
    const planned = polylines.filter(item => item.args[1].color !== '#39FF14');
    const recorded = polylines.filter(item => item.args[1].color === '#39FF14');
    assert.equal(planned.length, 1);
    assert.equal(recorded.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(recorded[0].args[0])), [
        [55, 37], [55.0002, 37.0002]
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(recorded[1].args[0])), [
        [56, 38], [56.0002, 38.0002]
    ]);
});

test('production shows safe navigation stats and hides them for free tracking', () => {
    const app = loadApp();
    const session = activeNavigationSession('off_route');
    app.context.__controller = { session };
    app.context.__map = {
        removeLayer() {}, fitBounds() {}, setView() {}, getZoom() { return 13; }
    };
    app.evaluate('map = __map; trackingController = __controller;');

    app.api.renderTrackingSession(session);

    const stats = app.elements.get('navigation-stats');
    assert.equal(stats.classList.contains('hidden'), false);
    assert.equal(
        app.elements.get('navigation-route-name').textContent,
        '<img src=x onerror=alert(1)>'
    );
    assert.equal(app.elements.get('navigation-route-name').innerHTML, '');
    assert.match(app.elements.get('navigation-status').textContent, /отклонились/i);
    assert.match(app.elements.get('navigation-breaks').textContent, /1/);

    const free = { ...session, navigation: null };
    app.context.__controller.session = free;
    app.api.renderTrackingSession(free);
    assert.equal(stats.classList.contains('hidden'), true);
});

test('heading marker updates only for a finite heading', () => {
    const app = loadApp();
    app.context.__map = { removeLayer() {} };
    app.evaluate('map = __map;');

    for (const heading of [null, NaN, Infinity]) {
        app.api.updateTrackingHeading({
            lat: 55,
            lng: 37,
            heading
        });
    }
    assert.equal(app.layers.filter(item => item.kind === 'marker').length, 0);

    app.api.updateTrackingHeading({ lat: 55, lng: 37, heading: 120 });
    assert.equal(app.layers.filter(item => item.kind === 'marker').length, 1);
});

test('off-route haptic fires once per transition and missing API is safe', () => {
    const app = loadApp();
    let haptics = 0;
    app.context.Telegram.WebApp.HapticFeedback.notificationOccurred =
        () => { haptics += 1; };
    app.context.__map = {
        removeLayer() {}, fitBounds() {}, setView() {}, getZoom() { return 13; }
    };
    app.evaluate('map = __map;');
    const onRoute = activeNavigationSession('on_route');
    const offRoute = activeNavigationSession('off_route');

    app.api.renderTrackingSession(onRoute);
    app.api.renderTrackingSession(offRoute);
    app.api.renderTrackingSession(offRoute);
    assert.equal(haptics, 1);

    app.context.Telegram.WebApp.HapticFeedback = undefined;
    app.api.renderTrackingSession(onRoute);
    assert.doesNotThrow(() => app.api.renderTrackingSession(offRoute));
});

test('recovery modal reports route name, progress, remaining, and status', () => {
    const app = loadApp();
    const session = activeNavigationSession('off_route');
    app.context.__controller = { session };
    app.evaluate('trackingController = __controller;');

    app.api.showTrackingRecoveryModal();

    const summary = app.elements.get('tracking-recovery-summary').textContent;
    assert.match(summary, /<img src=x onerror=alert\(1\)>/);
    assert.match(summary, /50%/);
    assert.match(summary, /0\.06 км/);
    assert.match(summary, /отклонились/i);
    assert.equal(
        app.elements.get('tracking-recovery-summary').innerHTML,
        ''
    );
});

test('approaching-start UI reports distance to the first route point', () => {
    const app = loadApp();
    const session = activeNavigationSession('approaching_start');
    session.lastValidPoint = {
        lat: 55.001,
        lng: 37,
        accuracy: 5,
        timestamp: 8000
    };
    app.context.__controller = { session };
    app.context.__map = {
        removeLayer() {}, fitBounds() {}, setView() {}, getZoom() { return 13; }
    };
    app.evaluate('map = __map; trackingController = __controller;');

    app.api.renderTrackingSession(session);

    assert.match(
        app.elements.get('navigation-deviation').textContent,
        /До старта: \d+ м/
    );
});

test('navigation lifecycle survives WebView hide and full app reload', async () => {
    const store = memoryStore();
    const firstGeo = controlledGeolocation();
    let now = 1000;
    const navigation = Navigation.createNavigationState({
        source: 'saved',
        savedRouteId: 'saved-42',
        name: 'Reload route',
        points: [
            { lat: 55, lng: 37 },
            { lat: 55.001, lng: 37.001 }
        ],
        distanceKm: 0.13
    });
    const firstController = new Tracking.TrackingController({
        store,
        geolocation: firstGeo,
        now: () => now
    });
    await firstController.start({ id: 'reload', navigation });
    firstGeo.emit(55, 37, 5, now += 1000);
    await firstController.flush();
    firstGeo.emit(55.0003, 37.0003, 5, now += 10_000);
    await firstController.flush();
    const progressBeforeReload = firstController.session.navigation.progressM;

    await firstController.handleVisibility('hidden');
    assert.equal(firstController.session.status, 'interrupted');
    assert.equal(firstController.session.interruptionCount, 1);

    const secondGeo = controlledGeolocation();
    const secondController = new Tracking.TrackingController({
        store,
        geolocation: secondGeo,
        now: () => now += 1000
    });
    const restored = await secondController.restore();
    assert.equal(secondGeo.watches, 0);
    assert.equal(restored.navigation.route.savedRouteId, 'saved-42');
    assert.equal(restored.navigation.progressM, progressBeforeReload);
    assert.equal(restored.segments.length, 1);

    const reloadedApp = loadApp();
    reloadedApp.context.__controller = secondController;
    reloadedApp.context.__map = {
        removeLayer() {}, fitBounds() {}, setView() {}, getZoom() { return 13; }
    };
    reloadedApp.evaluate('map = __map; trackingController = __controller;');
    reloadedApp.api.renderTrackingSession(restored);
    assert.equal(
        reloadedApp.layers.filter(item => item.kind === 'polyline' &&
            item.args[1].color !== '#39FF14').length,
        1
    );
    assert.equal(
        reloadedApp.elements.get('navigation-route-name').textContent,
        'Reload route'
    );

    await secondController.resume();
    assert.equal(secondController.session.segments.length, 2);
    secondGeo.emit(55.0004, 37.0004, 5, now += 10_000);
    await secondController.flush();
    secondGeo.emit(55.0005, 37.0005, 5, now += 10_000);
    await secondController.flush();
    reloadedApp.api.renderTrackingSession(secondController.session);
    const recorded = reloadedApp.layers.filter(item =>
        item.kind === 'polyline' && item.args[1].color === '#39FF14'
    );
    assert.ok(recorded.every(item => item.args[0].length <= 2));
});
