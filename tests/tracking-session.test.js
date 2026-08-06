const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Tracking = require('../mini-app/tracking-session.js');
const Navigation = require('../mini-app/navigation-session.js');

const BASE = 1_700_000_000_000;

function point(lat, lng, timestamp, accuracy = 5) {
    return { lat, lng, timestamp, accuracy };
}

function accepted(session, p) {
    const result = Tracking.acceptPoint(session, p);
    assert.equal(result.accepted, true);
    return result.session;
}

function plannedNavigation(source = 'auto') {
    return Navigation.createNavigationState({
        source,
        savedRouteId: source === 'saved' ? 'saved-123' : null,
        name: source === 'saved' ? 'Сохранённый маршрут' : 'Маршрут',
        points: [
            { lat: 55, lng: 37 },
            { lat: 55.001, lng: 37.001 }
        ],
        distanceKm: 0.13
    });
}

function fakeStore(initial = null) {
    let value = initial;
    return {
        saves: [],
        clears: 0,
        async load() { return value; },
        async save(session) {
            const copy = structuredClone(session);
            this.saves.push(copy);
            value = copy;
        },
        async clear() { this.clears += 1; value = null; }
    };
}

function fakeGeo() {
    return {
        nextId: 1,
        watches: new Map(),
        cleared: [],
        watchPosition(success, error) {
            const id = this.nextId++;
            this.watches.set(id, { success, error });
            return id;
        },
        clearWatch(id) {
            this.cleared.push(id);
            this.watches.delete(id);
        },
        emit(p) {
            const watch = [...this.watches.values()][0];
            watch.success({ coords: p, timestamp: p.timestamp });
        },
        fail(code) {
            const watch = [...this.watches.values()][0];
            watch.error({ code });
        }
    };
}

function fakeWakeLock() {
    const sentinels = [];
    return {
        sentinels,
        async request(kind) {
            assert.equal(kind, 'screen');
            const listeners = {};
            const sentinel = {
                released: false,
                addEventListener(name, fn) { listeners[name] = fn; },
                async release() {
                    this.released = true;
                    if (listeners.release) listeners.release();
                },
                unexpectedRelease() {
                    this.released = true;
                    if (listeners.release) listeners.release();
                }
            };
            sentinels.push(sentinel);
            return sentinel;
        }
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function wakeSentinel() {
    const listeners = {};
    return {
        released: false,
        addEventListener(name, fn) { listeners[name] = fn; },
        async release() {
            this.released = true;
            if (listeners.release) listeners.release();
        },
        unexpectedRelease() {
            this.released = true;
            if (listeners.release) listeners.release();
        }
    };
}

function deferredWakeLock() {
    const requests = [];
    return {
        requests,
        request(kind) {
            assert.equal(kind, 'screen');
            const pending = deferred();
            requests.push(pending);
            return pending.promise;
        }
    };
}

describe('tracking session model', () => {
    it('uses version 2 and stores null navigation for free tracking', () => {
        const session = Tracking.createSession({ now: BASE, id: 'free' });
        assert.equal(Tracking.SESSION_VERSION, 2);
        assert.equal(session.navigation, null);
    });

    it('copies navigation into the same tracking session', () => {
        const navigation = plannedNavigation('saved');
        const session = Tracking.createSession({
            now: BASE,
            id: 'navigation',
            navigation
        });

        assert.deepEqual(session.navigation, navigation);
        assert.notEqual(session.navigation, navigation);
        assert.equal(session.navigation.route.savedRouteId, 'saved-123');
    });

    it('migrates a valid version 1 free-tracking session without loss', () => {
        const current = Tracking.createSession({ now: BASE, id: 'legacy' });
        current.version = 1;
        delete current.navigation;
        current.segments = [[point(55, 37, BASE + 1000)]];
        current.lastValidPoint = current.segments[0][0];
        current.lastAcceptedAt = BASE + 1000;

        const migrated = Tracking.validateSession(current);

        assert.equal(migrated.version, 2);
        assert.equal(migrated.navigation, null);
        assert.deepEqual(migrated.segments, current.segments);
    });

    it('drops corrupted navigation without destroying valid GPS data', () => {
        const current = Tracking.createSession({
            now: BASE,
            id: 'corrupt-navigation',
            navigation: plannedNavigation()
        });
        current.segments = [[point(55, 37, BASE + 1000)]];
        current.lastValidPoint = current.segments[0][0];
        current.lastAcceptedAt = BASE + 1000;
        current.navigation.progressM = Infinity;

        const restored = Tracking.validateSession(current);

        assert.ok(restored);
        assert.equal(restored.navigation, null);
        assert.deepEqual(restored.segments, current.segments);
    });

    it('creates a new active versioned session', () => {
        const session = Tracking.createSession({ now: BASE, id: 'session-1' });
        assert.equal(session.version, Tracking.SESSION_VERSION);
        assert.equal(session.id, 'session-1');
        assert.equal(session.status, 'active');
        assert.equal(session.startedAt, BASE);
        assert.deepEqual(session.segments, [[]]);
        assert.equal(session.currentSegmentIndex, 0);
        assert.equal(session.totalPausedMs, 0);
    });

    it('stores an accepted GPS point', () => {
        const session = Tracking.createSession({ now: BASE, id: 's' });
        const result = Tracking.acceptPoint(session, point(55.75, 37.61, BASE + 1000));
        assert.equal(result.accepted, true);
        assert.deepEqual(result.session.segments[0][0], point(55.75, 37.61, BASE + 1000));
    });

    it('does not store a point rejected for accuracy', () => {
        const session = Tracking.createSession({ now: BASE, id: 's' });
        const result = Tracking.acceptPoint(session, point(55.75, 37.61, BASE + 1000, 100));
        assert.equal(result.accepted, false);
        assert.equal(result.reason, 'accuracy');
        assert.equal(Tracking.flattenSegments(result.session.segments).length, 0);
    });

    it('manual pause closes the segment and rejects points', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(55.75, 37.61, BASE + 1000));
        session = Tracking.pauseSession(session, BASE + 2000);
        assert.equal(session.status, 'paused');
        assert.equal(session.pausedAt, BASE + 2000);
        assert.equal(Tracking.acceptPoint(session, point(55.751, 37.611, BASE + 3000)).reason, 'not_active');
    });

    it('resume starts a new segment', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(55.75, 37.61, BASE + 1000));
        session = Tracking.pauseSession(session, BASE + 2000);
        session = Tracking.resumeSession(session, BASE + 7000);
        assert.equal(session.status, 'active');
        assert.equal(session.totalPausedMs, 5000);
        assert.equal(session.segments.length, 2);
        assert.equal(session.currentSegmentIndex, 1);
    });

    it('does not connect points in different segments', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(0, 0, BASE + 1000));
        session = Tracking.pauseSession(session, BASE + 2000);
        session = Tracking.resumeSession(session, BASE + 3000);
        session = accepted(session, point(1, 1, BASE + 4000));
        assert.deepEqual(Tracking.getRenderableSegments(session), [
            [[0, 0]],
            [[1, 1]]
        ]);
    });

    it('does not count distance between segments', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(0, 0, BASE + 1000));
        session = Tracking.pauseSession(session, BASE + 2000);
        session = Tracking.resumeSession(session, BASE + 3000);
        session = accepted(session, point(10, 10, BASE + 4000));
        assert.equal(Tracking.sessionDistanceKm(session), 0);
    });

    it('smoothing only reads the current segment', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(50, 50, BASE + 1000));
        session = Tracking.pauseSession(session, BASE + 2000);
        session = Tracking.resumeSession(session, BASE + 3000);
        session = accepted(session, point(1, 2, BASE + 4000));
        assert.deepEqual(session.segments[1][0], point(1, 2, BASE + 4000));
    });

    it('a gap over 30 seconds creates a new segment', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(55, 37, BASE + 1000));
        const result = Tracking.acceptPoint(session, point(56, 38, BASE + 32_000));
        assert.equal(result.accepted, true);
        assert.equal(result.gap, true);
        assert.equal(result.session.segments.length, 2);
    });

    it('elapsed time is timestamp based', () => {
        const session = Tracking.createSession({ now: BASE, id: 's' });
        assert.equal(Tracking.elapsedMs(session, BASE + 12_345), 12_345);
    });

    it('manual pause is excluded from elapsed time', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = Tracking.pauseSession(session, BASE + 5000);
        assert.equal(Tracking.elapsedMs(session, BASE + 15_000), 5000);
        session = Tracking.resumeSession(session, BASE + 15_000);
        assert.equal(Tracking.elapsedMs(session, BASE + 20_000), 10_000);
    });

    it('system interruption remains in elapsed time', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = Tracking.interruptSession(session, BASE + 5000);
        assert.equal(Tracking.elapsedMs(session, BASE + 15_000), 15_000);
    });

    it('rejects unsupported or corrupted sessions', () => {
        assert.equal(Tracking.validateSession({ version: 0 }), null);
        assert.equal(Tracking.validateSession({ version: Tracking.SESSION_VERSION, segments: 'bad' }), null);
    });

    it('enforces the point limit', () => {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session.segments[0] = Array.from({ length: Tracking.MAX_POINTS }, (_, i) =>
            point(0, i / 100000, BASE + i + 1));
        session.lastAcceptedAt = BASE + Tracking.MAX_POINTS;
        const result = Tracking.acceptPoint(session, point(0, 1, BASE + Tracking.MAX_POINTS + 1));
        assert.equal(result.reason, 'point_limit');
    });
});

describe('controller lifecycle and persistence', () => {
    it('starts navigation once under concurrent double start', async () => {
        const store = fakeStore();
        const geo = fakeGeo();
        const wake = fakeWakeLock();
        const controller = new Tracking.TrackingController({
            store, geolocation: geo, wakeLock: wake, now: () => BASE
        });
        const options = { id: 'navigation', navigation: plannedNavigation() };

        const [first, second] = await Promise.all([
            controller.start(options),
            controller.start(options)
        ]);

        assert.equal(first.id, 'navigation');
        assert.equal(second.id, 'navigation');
        assert.ok(first.navigation);
        assert.equal(geo.watches.size, 1);
        assert.equal(wake.sentinels.length, 1);
        assert.equal(store.saves.filter(item => item.id === 'navigation').length, 1);
    });

    it('updates navigation only for accepted GPS points', async () => {
        const store = fakeStore();
        const geo = fakeGeo();
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store, geolocation: geo, now: () => now
        });
        await controller.start({
            id: 'navigation',
            navigation: plannedNavigation()
        });

        geo.emit(point(55, 37, now += 1000));
        await controller.flush();
        assert.equal(controller.session.navigation.status, 'on_route');
        const activatedProgress = controller.session.navigation.progressM;

        geo.emit(point(55.0005, 37.0005, now += 20_000));
        await controller.flush();
        assert.ok(controller.session.navigation.progressM > activatedProgress);
        const acceptedProgress = controller.session.navigation.progressM;

        geo.emit(point(55.0007, 37.0007, now += 1000, 500));
        await controller.flush();
        assert.equal(controller.session.navigation.progressM, acceptedProgress);
    });

    it('reports heading only with an accepted GPS position', async () => {
        const geo = fakeGeo();
        const positions = [];
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store: fakeStore(),
            geolocation: geo,
            now: () => now,
            onPosition: value => positions.push(value)
        });
        await controller.start('heading');

        geo.emit({ ...point(55, 37, now += 1000), heading: 120 });
        await controller.flush();
        geo.emit({ ...point(55.0001, 37.0001, now += 1000, 500), heading: 180 });
        await controller.flush();

        assert.deepEqual(positions, [{ lat: 55, lng: 37, heading: 120 }]);
    });

    it('pause keeps progress and resume creates a new GPS segment', async () => {
        const geo = fakeGeo();
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: geo, now: () => now
        });
        await controller.start({
            id: 'navigation',
            navigation: plannedNavigation()
        });
        geo.emit(point(55, 37, now += 1000));
        await controller.flush();
        geo.emit(point(55.0003, 37.0003, now += 10_000));
        await controller.flush();
        const progress = controller.session.navigation.progressM;

        await controller.pause();
        now += 5000;
        assert.equal(controller.session.navigation.progressM, progress);
        await controller.resume();

        assert.equal(controller.session.navigation.progressM, progress);
        assert.equal(controller.session.segments.length, 2);
        assert.equal(controller.session.segments[1].length, 0);
    });

    it('restores navigation from the same persisted session as GPS segments', async () => {
        let saved = Tracking.createSession({
            now: BASE,
            id: 'navigation',
            navigation: plannedNavigation('saved')
        });
        saved = accepted(saved, point(55, 37, BASE + 1000));
        const store = fakeStore(saved);
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => BASE + 5000
        });

        const restored = await controller.restore();

        assert.equal(restored.navigation.route.source, 'saved');
        assert.equal(restored.navigation.route.savedRouteId, 'saved-123');
        assert.equal(restored.segments[0].length, 1);
        assert.deepEqual(store.saves.at(-1).navigation, restored.navigation);
    });

    it('restores an active session as interrupted without losing points', async () => {
        let saved = Tracking.createSession({ now: BASE, id: 's' });
        saved = accepted(saved, point(55, 37, BASE + 1000));
        const controller = new Tracking.TrackingController({
            store: fakeStore(saved), geolocation: fakeGeo(), now: () => BASE + 5000
        });
        const restored = await controller.restore();
        assert.equal(restored.status, 'interrupted');
        assert.equal(restored.segments[0].length, 1);
        assert.equal(controller.watchId, null);
    });

    it('restores a paused session without starting GPS', async () => {
        const geo = fakeGeo();
        const paused = Tracking.pauseSession(Tracking.createSession({ now: BASE, id: 's' }), BASE + 1000);
        const controller = new Tracking.TrackingController({
            store: fakeStore(paused), geolocation: geo, now: () => BASE + 5000
        });
        await controller.restore();
        assert.equal(controller.session.status, 'paused');
        assert.equal(geo.watches.size, 0);
    });

    it('clears corrupted restored data safely', async () => {
        const store = fakeStore({ version: -1, segments: [] });
        const controller = new Tracking.TrackingController({ store, geolocation: fakeGeo() });
        assert.equal(await controller.restore(), null);
        assert.equal(store.clears, 1);
    });

    it('serializes writes so an older async write cannot win', async () => {
        const resolvers = [];
        const writes = [];
        const store = {
            load: async () => null,
            clear: async () => {},
            save: session => new Promise(resolve => {
                writes.push(session.updatedAt);
                resolvers.push(resolve);
            })
        };
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => ++now
        });
        const first = controller.start('s');
        await Promise.resolve();
        const second = controller.interrupt();
        assert.equal(writes.length, 1);
        resolvers[0]();
        await first;
        await Promise.resolve();
        assert.equal(writes.length, 2);
        resolvers[1]();
        await second;
        assert.ok(writes[1] > writes[0]);
    });

    it('waits for pending save before clear and cannot restore a deleted session', async () => {
        const pendingSave = deferred();
        const events = [];
        let persisted = null;
        const store = {
            async load() { return persisted; },
            save(session) {
                events.push('save_started');
                return pendingSave.promise.then(() => {
                    persisted = structuredClone(session);
                    events.push('save_finished');
                });
            },
            async clear() {
                events.push('clear');
                persisted = null;
            }
        };
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => BASE
        });

        const startPromise = controller.start('s');
        await Promise.resolve();
        const deletePromise = controller.delete();
        assert.deepEqual(events, ['save_started']);

        pendingSave.resolve();
        await Promise.all([startPromise, deletePromise]);
        assert.deepEqual(events, ['save_started', 'save_finished', 'clear']);
        assert.equal(await controller.restore(), null);
        assert.equal(controller.session, null);
        assert.equal(persisted, null);
    });

    it('deletes safely immediately after an accepted GPS point', async () => {
        const pointSave = deferred();
        const events = [];
        let saveCount = 0;
        let persisted = null;
        const store = {
            async load() { return persisted; },
            save(session) {
                saveCount += 1;
                if (saveCount === 1) {
                    persisted = structuredClone(session);
                    return Promise.resolve();
                }
                events.push('point_save_started');
                return pointSave.promise.then(() => {
                    persisted = structuredClone(session);
                    events.push('point_save_finished');
                });
            },
            async clear() {
                events.push('clear');
                persisted = null;
            }
        };
        const geo = fakeGeo();
        const controller = new Tracking.TrackingController({
            store, geolocation: geo, now: () => BASE
        });
        await controller.start('s');
        geo.emit(point(55, 37, BASE + 1000));
        await Promise.resolve();

        const deletePromise = controller.delete();
        pointSave.resolve();
        await deletePromise;

        assert.deepEqual(events, ['point_save_started', 'point_save_finished', 'clear']);
        assert.equal(await controller.restore(), null);
        assert.equal(persisted, null);
    });

    it('a rejected save does not block delete or a later start', async () => {
        let saves = 0;
        let clears = 0;
        const store = {
            async load() { return null; },
            async save() {
                saves += 1;
                if (saves === 1) throw new Error('write_failed');
            },
            async clear() { clears += 1; }
        };
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => BASE
        });
        await assert.rejects(controller.start('first'), /write_failed/);
        await controller.delete();
        await controller.start('second');
        assert.equal(clears, 1);
        assert.equal(saves, 2);
    });

    it('requests Wake Lock on start and resume', async () => {
        const wake = fakeWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        await controller.start('s');
        await controller.pause();
        await controller.resume();
        assert.equal(wake.sentinels.length, 2);
    });

    it('re-requests Wake Lock after visible restore while active', async () => {
        const wake = fakeWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake,
            visibility: () => 'visible', now: () => BASE
        });
        await controller.start('s');
        wake.sentinels[0].unexpectedRelease();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(wake.sentinels.length, 2);
    });

    it('releases a request that resolves after pause', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const pausePromise = controller.pause();
        const late = wakeSentinel();
        wake.requests[0].resolve(late);
        await Promise.all([startPromise, pausePromise]);
        assert.equal(late.released, true);
        assert.equal(controller.wakeSentinel, null);
    });

    it('releases a request that resolves after hidden interruption', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake,
            visibility: () => 'visible', now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const hiddenPromise = controller.handleVisibility('hidden');
        const late = wakeSentinel();
        wake.requests[0].resolve(late);
        await Promise.all([startPromise, hiddenPromise]);
        assert.equal(late.released, true);
        assert.equal(controller.session.status, 'interrupted');
    });

    it('releases a request that resolves after finish', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const finishPromise = controller.finish();
        const late = wakeSentinel();
        wake.requests[0].resolve(late);
        await Promise.all([startPromise, finishPromise]);
        assert.equal(late.released, true);
        assert.equal(controller.wakeSentinel, null);
    });

    it('releases a request that resolves after delete', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const deletePromise = controller.delete();
        const late = wakeSentinel();
        wake.requests[0].resolve(late);
        await Promise.all([startPromise, deletePromise]);
        assert.equal(late.released, true);
        assert.equal(controller.wakeSentinel, null);
    });

    it('coalesces pageshow events while a Wake Lock request is pending', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake,
            visibility: () => 'visible', now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const pageShows = [
            controller.handlePageShow(),
            controller.handlePageShow(),
            controller.handlePageShow()
        ];
        assert.equal(wake.requests.length, 1);
        wake.requests[0].resolve(wakeSentinel());
        await Promise.all([startPromise, ...pageShows]);
        assert.equal(wake.requests.length, 1);
    });

    it('allows one new Wake Lock request after resume', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const first = wakeSentinel();
        wake.requests[0].resolve(first);
        await startPromise;
        await controller.pause();
        const resumePromise = controller.resume();
        await Promise.resolve();
        assert.equal(wake.requests.length, 2);
        wake.requests[1].resolve(wakeSentinel());
        await resumePromise;
    });

    it('does not let an old lifecycle sentinel replace the resumed sentinel', async () => {
        const wake = deferredWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        const startPromise = controller.start('s');
        await Promise.resolve();
        const pausePromise = controller.pause();
        const resumePromise = controller.resume();
        assert.equal(wake.requests.length, 1);

        const oldSentinel = wakeSentinel();
        wake.requests[0].resolve(oldSentinel);
        for (let i = 0; i < 5 && wake.requests.length < 2; i += 1) {
            await Promise.resolve();
        }
        assert.equal(wake.requests.length, 2);
        const newSentinel = wakeSentinel();
        wake.requests[1].resolve(newSentinel);
        await Promise.all([startPromise, pausePromise, resumePromise]);

        assert.equal(oldSentinel.released, true);
        assert.equal(controller.wakeSentinel, newSentinel);
        assert.equal(newSentinel.released, false);
    });

    it('releases Wake Lock on pause and finish', async () => {
        const wake = fakeWakeLock();
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: wake, now: () => BASE
        });
        await controller.start('s');
        await controller.pause();
        assert.equal(wake.sentinels[0].released, true);
        await controller.resume();
        await controller.finish();
        assert.equal(wake.sentinels[1].released, true);
    });

    it('continues tracking without Wake Lock API and warns', async () => {
        const warnings = [];
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: fakeGeo(), wakeLock: null,
            onWarning: value => warnings.push(value), now: () => BASE
        });
        await controller.start('s');
        assert.equal(controller.session.status, 'active');
        assert.deepEqual(warnings, ['wake_lock_unavailable']);
    });

    it('repeated lifecycle events never create multiple watches', async () => {
        const geo = fakeGeo();
        let visibility = 'visible';
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: geo,
            visibility: () => visibility, now: () => BASE
        });
        await controller.start('s');
        await controller.handlePageShow();
        await controller.handlePageShow();
        assert.equal(geo.watches.size, 1);
    });

    it('permission denied does not retry indefinitely', async () => {
        const geo = fakeGeo();
        const errors = [];
        const controller = new Tracking.TrackingController({
            store: fakeStore(), geolocation: geo, onGpsError: e => errors.push(e), now: () => BASE
        });
        await controller.start('s');
        geo.fail(1);
        await Promise.resolve();
        await controller.handlePageShow();
        assert.equal(errors[0], 'permission_denied');
        assert.equal(geo.nextId, 2);
    });

    it('successful finish returns segments and clears storage', async () => {
        const store = fakeStore();
        const geo = fakeGeo();
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store, geolocation: geo, now: () => now
        });
        await controller.start('s');
        geo.emit(point(55, 37, now += 1000));
        await controller.flush();
        geo.emit(point(55.0001, 37.0001, now += 10_000));
        await controller.flush();
        const route = await controller.finish();
        assert.equal(route.segments.length, 1);
        assert.ok(route.distance_km > 0);
        assert.equal(store.clears, 1);
    });

    it('failed finish keeps the saved session', async () => {
        const store = fakeStore();
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => BASE
        });
        await controller.start('s');
        const route = await controller.finish();
        assert.equal(route, null);
        assert.equal(store.clears, 0);
    });

    it('insufficient finish retains planned navigation and progress', async () => {
        const store = fakeStore();
        const controller = new Tracking.TrackingController({
            store, geolocation: fakeGeo(), now: () => BASE
        });
        await controller.start({
            id: 'navigation',
            navigation: plannedNavigation()
        });
        const navigation = structuredClone(controller.session.navigation);

        assert.equal(await controller.finish(), null);
        assert.deepEqual(controller.session.navigation, navigation);
        assert.deepEqual(store.saves.at(-1).navigation, navigation);
        assert.equal(store.clears, 0);
    });

    it('keeps recording GPS after planned navigation is completed', async () => {
        let session = Tracking.createSession({
            now: BASE,
            id: 'completed-navigation',
            navigation: plannedNavigation()
        });
        session = accepted(session, point(55, 37, BASE + 1000));
        session = accepted(session, point(55.0001, 37.0001, BASE + 10_000));
        const geometry = Navigation.buildCumulativeDistances(
            session.navigation.route.points
        );
        session.navigation.status = 'completed';
        session.navigation.progressM = geometry.totalM;
        session.navigation.remainingM = 0;
        session.navigation.completedAt = BASE + 10_000;

        const geo = fakeGeo();
        let now = BASE + 20_000;
        const controller = new Tracking.TrackingController({
            store: fakeStore(session), geolocation: geo, now: () => now
        });
        await controller.restore();
        await controller.resume();
        geo.emit(point(55.0002, 37.0002, now += 10_000));
        await controller.flush();
        geo.emit(point(55.0003, 37.0003, now += 10_000));
        await controller.flush();

        assert.equal(controller.session.navigation.status, 'completed');
        assert.equal(controller.session.navigation.completedAt, BASE + 10_000);
        assert.equal(Tracking.flattenSegments(controller.session.segments).length, 4);
        const route = await controller.finish();
        assert.equal(route.points.length, 4);
    });
});

describe('segmented route output', () => {
    function twoSegmentSession() {
        let session = Tracking.createSession({ now: BASE, id: 's' });
        session = accepted(session, point(55, 37, BASE + 1000));
        session = accepted(session, point(55.0001, 37.0001, BASE + 10_000));
        session = Tracking.interruptSession(session, BASE + 11_000);
        session = Tracking.resumeSession(session, BASE + 12_000);
        session = accepted(session, point(56, 38, BASE + 13_000));
        session = accepted(session, point(56.0001, 38.0001, BASE + 20_000));
        return session;
    }

    it('finish builds flat points, source segments, and segment-only distance', () => {
        const route = Tracking.buildTrackingRoute(twoSegmentSession(), 'Track');
        assert.equal(route.points.length, 4);
        assert.equal(route.segments.length, 2);
        assert.ok(route.distance_km < 1);
    });

    it('GPX contains one trkseg per GPS segment', () => {
        const route = Tracking.buildTrackingRoute(twoSegmentSession(), 'Track');
        assert.equal((route.gpx.match(/<trkseg>/g) || []).length, 2);
        assert.equal((route.gpx.match(/<\/trkseg>/g) || []).length, 2);
    });

    it('full lifecycle preserves the break between A and B', async () => {
        const store = fakeStore();
        const geo = fakeGeo();
        let now = BASE;
        const controller = new Tracking.TrackingController({
            store, geolocation: geo, now: () => now
        });
        await controller.start('s');
        geo.emit(point(55, 37, now += 1000));
        await controller.flush();
        geo.emit(point(55.0001, 37.0001, now += 10_000));
        await controller.flush();
        await controller.handleVisibility('hidden');
        assert.equal(controller.session.status, 'interrupted');
        await controller.handleVisibility('visible');
        await controller.resume();
        geo.emit(point(56, 38, now += 1000));
        await controller.flush();
        geo.emit(point(56.0001, 38.0001, now += 10_000));
        await controller.flush();
        const route = await controller.finish();
        assert.equal(route.segments.length, 2);
        assert.ok(route.distance_km < 1);
        assert.equal((route.gpx.match(/<trkseg>/g) || []).length, 2);
        assert.deepEqual(Tracking.getRenderableSegments({ segments: route.segments }), [
            route.segments[0].map(p => [p.lat, p.lng]),
            route.segments[1].map(p => [p.lat, p.lng])
        ]);
    });

    it('production includes tracking module before app', () => {
        const html = fs.readFileSync(path.join(__dirname, '../mini-app/index.html'), 'utf8');
        assert.ok(html.indexOf('src="tracking-session.js"') < html.indexOf('src="app.js"'));
    });

    it('displayRoute renders source segments and keeps legacy routes compatible', () => {
        const source = fs.readFileSync(path.join(__dirname, '../mini-app/app.js'), 'utf8');
        const start = source.indexOf('function displayRoute(route)');
        const end = source.indexOf('// === Pace Calculator ===', start);
        const displayRouteSource = source.slice(start, end);
        assert.match(displayRouteSource, /route\.segments/);
        assert.match(displayRouteSource, /\[route\.points\]/);
        assert.doesNotMatch(displayRouteSource, /route\.points\.map\(p => \[p\.lat, p\.lng\]\)/);
    });

    it('production has no Service Worker or background GPS imitation', () => {
        const source = fs.readFileSync(path.join(__dirname, '../mini-app/tracking-session.js'), 'utf8');
        assert.doesNotMatch(source, /serviceWorker|ServiceWorker|register\s*\(/);
        assert.doesNotMatch(source, /LocationManager/);
    });
});
