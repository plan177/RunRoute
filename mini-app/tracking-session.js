(function (root, factory) {
    const navigation = root && root.RunRouteNavigation ?
        root.RunRouteNavigation :
        (typeof module !== 'undefined' && module.exports ?
            require('./navigation-session.js') : null);
    const api = factory(navigation);
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.RunRouteTracking = api;
})(typeof window !== 'undefined' ? window : globalThis, function (Navigation) {
    'use strict';

    const SESSION_VERSION = 2;
    const MAX_POINTS = 100000;
    const GAP_MS = 30000;
    const DEFAULT_FILTERS = Object.freeze({
        maxAccuracyM: 50,
        maxSpeedKmh: 20,
        minDistanceM: 5,
        smoothCount: 3
    });

    function copy(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function finite(value) {
        return typeof value === 'number' && Number.isFinite(value);
    }

    function newId() {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
        return 'tracking-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    }

    function createSession(options) {
        const opts = options || {};
        const now = finite(opts.now) ? opts.now : Date.now();
        const navigation = Navigation && opts.navigation ?
            Navigation.restoreNavigationState(opts.navigation) : null;
        return {
            version: SESSION_VERSION,
            id: opts.id || newId(),
            status: 'active',
            startedAt: now,
            pausedAt: null,
            totalPausedMs: 0,
            lastAcceptedAt: null,
            interruptedAt: null,
            segments: [[]],
            currentSegmentIndex: 0,
            lastValidPoint: null,
            updatedAt: now,
            interruptionCount: 0,
            navigation: navigation ? copy(navigation) : null
        };
    }

    function validPoint(point) {
        return point && finite(point.lat) && point.lat >= -90 && point.lat <= 90 &&
            finite(point.lng) && point.lng >= -180 && point.lng <= 180 &&
            finite(point.timestamp) && point.timestamp > 0 &&
            finite(point.accuracy) && point.accuracy >= 0;
    }

    function validateSession(value) {
        if (!value || ![1, SESSION_VERSION].includes(value.version) ||
            typeof value.id !== 'string' || !value.id ||
            !['active', 'paused', 'interrupted'].includes(value.status) ||
            !finite(value.startedAt) || !finite(value.totalPausedMs) ||
            !finite(value.updatedAt) || !Array.isArray(value.segments) ||
            !Number.isInteger(value.currentSegmentIndex) ||
            value.currentSegmentIndex < 0 || value.currentSegmentIndex >= value.segments.length) {
            return null;
        }
        let pointCount = 0;
        const segments = [];
        for (const segment of value.segments) {
            if (!Array.isArray(segment)) return null;
            const cleanSegment = [];
            for (const point of segment) {
                if (!validPoint(point)) return null;
                cleanSegment.push({
                    lat: point.lat,
                    lng: point.lng,
                    timestamp: point.timestamp,
                    accuracy: point.accuracy
                });
                pointCount += 1;
                if (pointCount > MAX_POINTS) return null;
            }
            segments.push(cleanSegment);
        }
        const nullableTime = value => value === null || finite(value);
        if (!nullableTime(value.pausedAt) || !nullableTime(value.lastAcceptedAt) ||
            !nullableTime(value.interruptedAt)) return null;
        const last = value.lastValidPoint === null ? null : value.lastValidPoint;
        if (last !== null && !validPoint(last)) return null;
        const navigation = value.version === 1 || !Navigation ? null :
            Navigation.restoreNavigationState(value.navigation);
        return {
            version: SESSION_VERSION,
            id: value.id,
            status: value.status,
            startedAt: value.startedAt,
            pausedAt: value.pausedAt,
            totalPausedMs: value.totalPausedMs,
            lastAcceptedAt: value.lastAcceptedAt,
            interruptedAt: value.interruptedAt,
            segments,
            currentSegmentIndex: value.currentSegmentIndex,
            lastValidPoint: last ? copy(last) : null,
            updatedAt: value.updatedAt,
            interruptionCount: Number.isInteger(value.interruptionCount) &&
                value.interruptionCount >= 0 ? value.interruptionCount : 0,
            navigation: navigation ? copy(navigation) : null
        };
    }

    function flattenSegments(segments) {
        return (segments || []).flatMap(segment => segment.map(point => ({ ...point })));
    }

    function haversine(lat1, lng1, lat2, lng2) {
        const radius = 6371;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLng = (lng2 - lng1) * Math.PI / 180;
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) ** 2;
        return radius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function pointCount(session) {
        return session.segments.reduce((sum, segment) => sum + segment.length, 0);
    }

    function startNewSegment(session) {
        const next = copy(session);
        const current = next.segments[next.currentSegmentIndex];
        if (current && current.length === 0) return next;
        next.segments.push([]);
        next.currentSegmentIndex = next.segments.length - 1;
        next.lastValidPoint = null;
        return next;
    }

    function smoothPoint(segment, point, count) {
        if (segment.length < count) return point;
        const recent = segment.slice(-count).concat(point);
        return {
            lat: recent.reduce((sum, item) => sum + item.lat, 0) / recent.length,
            lng: recent.reduce((sum, item) => sum + item.lng, 0) / recent.length,
            timestamp: point.timestamp,
            accuracy: point.accuracy
        };
    }

    function acceptPoint(session, rawPoint, options) {
        const filters = { ...DEFAULT_FILTERS, ...(options || {}) };
        const next = copy(session);
        if (next.status !== 'active') return { session: next, accepted: false, reason: 'not_active' };
        if (!validPoint(rawPoint)) return { session: next, accepted: false, reason: 'invalid' };
        if (rawPoint.accuracy > filters.maxAccuracyM) {
            return { session: next, accepted: false, reason: 'accuracy' };
        }
        if (pointCount(next) >= MAX_POINTS) {
            return { session: next, accepted: false, reason: 'point_limit' };
        }
        if (next.lastAcceptedAt !== null && rawPoint.timestamp <= next.lastAcceptedAt) {
            return { session: next, accepted: false, reason: 'timestamp' };
        }

        let working = next;
        let gap = false;
        if (working.lastAcceptedAt !== null && rawPoint.timestamp - working.lastAcceptedAt > GAP_MS) {
            working = startNewSegment(working);
            working.interruptionCount += 1;
            gap = true;
        }

        const previous = working.lastValidPoint;
        if (previous) {
            const distanceKm = haversine(previous.lat, previous.lng, rawPoint.lat, rawPoint.lng);
            const seconds = (rawPoint.timestamp - previous.timestamp) / 1000;
            if (seconds > 0 && distanceKm / seconds * 3600 > filters.maxSpeedKmh) {
                return { session: next, accepted: false, reason: 'speed' };
            }
            if (distanceKm * 1000 < filters.minDistanceM) {
                return { session: next, accepted: false, reason: 'distance' };
            }
        }

        const segment = working.segments[working.currentSegmentIndex];
        const normalized = {
            lat: rawPoint.lat,
            lng: rawPoint.lng,
            timestamp: rawPoint.timestamp,
            accuracy: rawPoint.accuracy
        };
        const smoothed = smoothPoint(segment, normalized, filters.smoothCount);
        segment.push(smoothed);
        working.lastAcceptedAt = normalized.timestamp;
        working.lastValidPoint = { ...smoothed };
        working.updatedAt = Math.max(working.updatedAt + 1, normalized.timestamp);
        return { session: working, accepted: true, gap, point: { ...smoothed } };
    }

    function pauseSession(session, now) {
        const next = copy(session);
        if (next.status !== 'active') return next;
        next.status = 'paused';
        next.pausedAt = now;
        next.updatedAt = Math.max(next.updatedAt + 1, now);
        return next;
    }

    function resumeSession(session, now) {
        let next = copy(session);
        if (!['paused', 'interrupted'].includes(next.status)) return next;
        if (next.status === 'paused' && next.pausedAt !== null) {
            next.totalPausedMs += Math.max(0, now - next.pausedAt);
        }
        next.status = 'active';
        next.pausedAt = null;
        next.interruptedAt = null;
        next = startNewSegment(next);
        next.updatedAt = Math.max(next.updatedAt + 1, now);
        return next;
    }

    function interruptSession(session, now) {
        const next = copy(session);
        if (next.status !== 'active') return next;
        next.status = 'interrupted';
        next.interruptedAt = now;
        next.interruptionCount += 1;
        next.updatedAt = Math.max(next.updatedAt + 1, now);
        return next;
    }

    function elapsedMs(session, now) {
        const manualPause = session.status === 'paused' && session.pausedAt !== null
            ? Math.max(0, now - session.pausedAt) : 0;
        return Math.max(0, now - session.startedAt - session.totalPausedMs - manualPause);
    }

    function sessionDistanceKm(session) {
        return session.segments.reduce((total, segment) => {
            for (let index = 1; index < segment.length; index += 1) {
                total += haversine(
                    segment[index - 1].lat, segment[index - 1].lng,
                    segment[index].lat, segment[index].lng
                );
            }
            return total;
        }, 0);
    }

    function getRenderableSegments(session) {
        return (session.segments || []).map(segment =>
            segment.map(point => [point.lat, point.lng]));
    }

    function escapeXml(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    }

    function makeSegmentedGPX(segments, name, exportedAt) {
        const exportTime = finite(exportedAt) ? exportedAt : Date.now();
        const safeName = escapeXml(name);
        let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
        xml += '<gpx version="1.1" creator="RunRouteBot" xmlns="http://www.topografix.com/GPX/1/1">\n';
        xml += '  <metadata><name>' + safeName + '</name><time>' +
            new Date(exportTime).toISOString() + '</time></metadata>\n';
        xml += '  <trk><name>' + safeName + '</name><type>running</type>\n';
        for (const segment of segments) {
            if (!segment.length) continue;
            xml += '    <trkseg>\n';
            for (const point of segment) {
                const timestamp = Math.min(point.timestamp, exportTime);
                xml += '      <trkpt lat="' + point.lat.toFixed(6) + '" lon="' +
                    point.lng.toFixed(6) + '"><ele>0</ele><time>' +
                    new Date(timestamp).toISOString() + '</time></trkpt>\n';
            }
            xml += '    </trkseg>\n';
        }
        xml += '  </trk>\n</gpx>';
        return xml;
    }

    function buildTrackingRoute(session, name, exportedAt) {
        const segments = session.segments.filter(segment => segment.length > 0).map(segment =>
            segment.map(point => ({ ...point, time: point.timestamp })));
        if (!segments.some(segment => segment.length >= 2)) return null;
        const distance = sessionDistanceKm(session);
        return {
            points: flattenSegments(segments).map(point => ({ ...point, time: point.timestamp })),
            segments,
            distance_km: distance,
            accuracy: 0,
            gpx: makeSegmentedGPX(segments, name || 'Live Track', exportedAt)
        };
    }

    function createIndexedDbStore(options) {
        const opts = options || {};
        const indexedDb = opts.indexedDB ||
            (typeof indexedDB !== 'undefined' ? indexedDB : null);
        const dbName = opts.dbName || 'runroute-tracking';
        const storeName = 'active-session';
        const key = 'current';

        function open() {
            if (!indexedDb) return Promise.reject(new Error('indexeddb_unavailable'));
            return new Promise((resolve, reject) => {
                const request = indexedDb.open(dbName, SESSION_VERSION);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(new Error('indexeddb_open_failed'));
            });
        }

        async function transact(mode, action) {
            const db = await open();
            try {
                return await new Promise((resolve, reject) => {
                    const transaction = db.transaction(storeName, mode);
                    const store = transaction.objectStore(storeName);
                    let result;
                    transaction.oncomplete = () => resolve(result);
                    transaction.onerror = () => reject(new Error('indexeddb_transaction_failed'));
                    transaction.onabort = () => reject(new Error('indexeddb_transaction_failed'));
                    action(store, value => { result = value; });
                });
            } finally {
                db.close();
            }
        }

        return {
            async load() {
                return transact('readonly', (store, done) => {
                    const request = store.get(key);
                    request.onsuccess = () => done(request.result || null);
                });
            },
            async save(session) {
                const snapshot = validateSession(session);
                if (!snapshot) throw new Error('invalid_session');
                return transact('readwrite', (store, done) => {
                    const request = store.get(key);
                    request.onsuccess = () => {
                        const current = request.result;
                        if (!current || !finite(current.updatedAt) ||
                            snapshot.updatedAt >= current.updatedAt) {
                            store.put(snapshot, key);
                        }
                        done(snapshot);
                    };
                });
            },
            async clear() {
                return transact('readwrite', (store, done) => {
                    store.delete(key);
                    done(null);
                });
            }
        };
    }

    function gpsErrorCode(error) {
        if (!error) return 'unknown';
        if (error.code === 1) return 'permission_denied';
        if (error.code === 2) return 'position_unavailable';
        if (error.code === 3) return 'timeout';
        return 'unknown';
    }

    class TrackingController {
        constructor(options) {
            const opts = options || {};
            this.store = opts.store;
            this.geolocation = opts.geolocation || null;
            this.wakeLock = opts.wakeLock || null;
            this.now = opts.now || (() => Date.now());
            this.visibility = opts.visibility || (() => 'visible');
            this.onChange = opts.onChange || (() => {});
            this.onWarning = opts.onWarning || (() => {});
            this.onGpsError = opts.onGpsError || (() => {});
            this.onPosition = opts.onPosition || (() => {});
            this.session = null;
            this.watchId = null;
            this.wakeSentinel = null;
            this.wakeRequestPromise = null;
            this.wakeRequestGeneration = null;
            this.wakeGeneration = 0;
            this.writeQueue = Promise.resolve();
            this.persistenceEnabled = true;
            this.acceptingPoints = false;
            this.permissionDenied = false;
        }

        _notify() {
            this.onChange(this.session ? copy(this.session) : null);
        }

        _persist() {
            if (!this.persistenceEnabled || !this.session || !this.store) {
                return this.writeQueue;
            }
            const snapshot = copy(this.session);
            const save = () => this.store.save(snapshot);
            this.writeQueue = this.writeQueue.then(save, save);
            return this.writeQueue;
        }

        flush() {
            return this.writeQueue;
        }

        async restore() {
            if (!this.store) return null;
            const raw = await this.store.load();
            if (!raw) return null;
            const restored = validateSession(raw);
            if (!restored) {
                await this.store.clear();
                return null;
            }
            this.session = restored.status === 'active'
                ? interruptSession(restored, this.now()) : restored;
            this.acceptingPoints = false;
            if (restored.status === 'active') await this._persist();
            this._notify();
            return copy(this.session);
        }

        async start(options) {
            if (this.session) return copy(this.session);
            if (!this.geolocation || typeof this.geolocation.watchPosition !== 'function') {
                this.onGpsError('unsupported');
                return null;
            }
            const opts = typeof options === 'string' ?
                { id: options, navigation: null } : (options || {});
            this.persistenceEnabled = true;
            this.acceptingPoints = true;
            this.wakeGeneration += 1;
            this.session = createSession({
                now: this.now(),
                id: opts.id,
                navigation: opts.navigation || null
            });
            this.permissionDenied = false;
            this._notify();
            const persisted = this._persist();
            this._startWatch();
            await this._requestWakeLock();
            await persisted;
            return copy(this.session);
        }

        _startWatch() {
            if (this.watchId !== null || this.permissionDenied || !this.session ||
                this.session.status !== 'active' || !this.geolocation) return;
            this.watchId = this.geolocation.watchPosition(
                position => {
                    if (!this.acceptingPoints || !this.session ||
                        this.session.status !== 'active') return;
                    const coords = position.coords || {};
                    const previousAcceptedAt = this.session.lastAcceptedAt;
                    const result = acceptPoint(this.session, {
                        lat: coords.latitude !== undefined ? coords.latitude : coords.lat,
                        lng: coords.longitude !== undefined ? coords.longitude : coords.lng,
                        accuracy: coords.accuracy,
                        timestamp: position.timestamp || coords.timestamp || this.now()
                    });
                    if (!result.accepted) return;
                    this.session = result.session;
                    if (this.session.navigation && Navigation) {
                        this.session.navigation = Navigation.updateNavigationState(
                            this.session.navigation,
                            this.session.lastValidPoint,
                            this.session.lastAcceptedAt,
                            { previousAcceptedAt }
                        );
                    }
                    if (finite(coords.heading)) {
                        this.onPosition({
                            lat: this.session.lastValidPoint.lat,
                            lng: this.session.lastValidPoint.lng,
                            heading: coords.heading
                        });
                    }
                    this._notify();
                    this._persist();
                },
                error => {
                    const code = gpsErrorCode(error);
                    if (code === 'permission_denied') {
                        this.permissionDenied = true;
                        this.acceptingPoints = false;
                        this.wakeGeneration += 1;
                        this._stopWatch();
                        if (this.session && this.session.status === 'active') {
                            this.session = interruptSession(this.session, this.now());
                            this._releaseWakeLock();
                            this._notify();
                        }
                    }
                    this.onGpsError(code);
                    if (this.session) this._persist();
                },
                { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
            );
        }

        _stopWatch() {
            if (this.watchId !== null && this.geolocation) {
                this.geolocation.clearWatch(this.watchId);
            }
            this.watchId = null;
        }

        async _requestWakeLock() {
            if (!this.session || this.session.status !== 'active' ||
                this.visibility() !== 'visible') return;
            if (!this.wakeLock || typeof this.wakeLock.request !== 'function') {
                this.onWarning('wake_lock_unavailable');
                return;
            }
            if (this.wakeSentinel && !this.wakeSentinel.released) return;
            const generation = this.wakeGeneration;
            if (this.wakeRequestPromise) {
                if (this.wakeRequestGeneration === generation) {
                    return this.wakeRequestPromise;
                }
                return this.wakeRequestPromise
                    .catch(() => null)
                    .then(() => this._requestWakeLock());
            }

            let requestPromise;
            requestPromise = (async () => {
                let sentinel;
                try {
                    sentinel = await this.wakeLock.request('screen');
                } catch (_) {
                    if (generation === this.wakeGeneration) {
                        this.onWarning('wake_lock_unavailable');
                    }
                    return null;
                } finally {
                    if (this.wakeRequestPromise === requestPromise) {
                        this.wakeRequestPromise = null;
                        this.wakeRequestGeneration = null;
                    }
                }

                if (generation !== this.wakeGeneration || !this.session ||
                    this.session.status !== 'active' ||
                    this.visibility() !== 'visible') {
                    if (sentinel && !sentinel.released && sentinel.release) {
                        try { await sentinel.release(); } catch (_) {}
                    }
                    return null;
                }

                this.wakeSentinel = sentinel;
                if (sentinel && sentinel.addEventListener) {
                    sentinel.addEventListener('release', () => {
                        if (this.wakeSentinel !== sentinel) return;
                        this.wakeSentinel = null;
                        if (generation === this.wakeGeneration && this.session &&
                            this.session.status === 'active' &&
                            this.visibility() === 'visible') {
                            this._requestWakeLock();
                        }
                    });
                }
                return sentinel;
            })();
            this.wakeRequestPromise = requestPromise;
            this.wakeRequestGeneration = generation;
            return requestPromise;
        }

        async _releaseWakeLock() {
            const sentinel = this.wakeSentinel;
            this.wakeSentinel = null;
            if (sentinel && !sentinel.released && sentinel.release) {
                try { await sentinel.release(); } catch (_) {}
            }
        }

        async pause() {
            if (!this.session) return null;
            this.acceptingPoints = false;
            this.wakeGeneration += 1;
            this.session = pauseSession(this.session, this.now());
            this._stopWatch();
            await this._releaseWakeLock();
            this._notify();
            await this._persist();
            return copy(this.session);
        }

        async resume() {
            if (!this.session) return null;
            this.wakeGeneration += 1;
            this.session = resumeSession(this.session, this.now());
            this.acceptingPoints = this.session.status === 'active';
            this.permissionDenied = false;
            this._notify();
            const persisted = this._persist();
            this._startWatch();
            await this._requestWakeLock();
            await persisted;
            return copy(this.session);
        }

        async interrupt() {
            if (!this.session) return null;
            this.acceptingPoints = false;
            this.wakeGeneration += 1;
            this.session = interruptSession(this.session, this.now());
            this._stopWatch();
            await this._releaseWakeLock();
            this._notify();
            await this._persist();
            return copy(this.session);
        }

        async handleVisibility(state) {
            const visibilityState = state || this.visibility();
            if (visibilityState === 'hidden' && this.session &&
                this.session.status === 'active') {
                return this.interrupt();
            }
            if (visibilityState === 'visible') this._notify();
            return this.session ? copy(this.session) : null;
        }

        async handlePageShow() {
            if (this.session && this.session.status === 'active') {
                this._startWatch();
                await this._requestWakeLock();
            }
        }

        async finish() {
            if (!this.session) return null;
            this.acceptingPoints = false;
            this.wakeGeneration += 1;
            this._stopWatch();
            await this._releaseWakeLock();
            const route = buildTrackingRoute(
                this.session,
                'Live Track ' + sessionDistanceKm(this.session).toFixed(1) + 'km',
                this.now()
            );
            if (!route) {
                await this._persist();
                return null;
            }
            await this.flush();
            await this.store.clear();
            this.session = null;
            this._notify();
            return route;
        }

        async delete() {
            this.acceptingPoints = false;
            this.persistenceEnabled = false;
            this.wakeGeneration += 1;
            this._stopWatch();
            await this._releaseWakeLock();
            const pendingWakeRequest = this.wakeRequestPromise;
            const pendingWrites = this.writeQueue;
            await pendingWrites.catch(() => undefined);
            if (this.store) await this.store.clear();
            if (pendingWakeRequest) await pendingWakeRequest.catch(() => undefined);
            await this._releaseWakeLock();
            this.session = null;
            this.writeQueue = Promise.resolve();
            this.persistenceEnabled = true;
            this._notify();
        }
    }

    return {
        SESSION_VERSION,
        MAX_POINTS,
        GAP_MS,
        DEFAULT_FILTERS,
        createSession,
        validateSession,
        acceptPoint,
        pauseSession,
        resumeSession,
        interruptSession,
        elapsedMs,
        sessionDistanceKm,
        flattenSegments,
        getRenderableSegments,
        makeSegmentedGPX,
        buildTrackingRoute,
        createIndexedDbStore,
        gpsErrorCode,
        TrackingController
    };
});
