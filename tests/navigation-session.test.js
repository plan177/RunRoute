const test = require('node:test');
const assert = require('node:assert/strict');

const Navigation = require('../mini-app/navigation-session.js');

function route(overrides = {}) {
    return {
        source: 'auto',
        savedRouteId: null,
        name: 'Круг',
        points: [
            { lat: 55.75, lng: 37.61 },
            { lat: 55.751, lng: 37.62 }
        ],
        distanceKm: 0.7,
        ...overrides
    };
}

test('validates and immutably copies a planned route', () => {
    const input = route();
    const actual = Navigation.validatePlannedRoute(input);

    assert.deepEqual(actual, input);
    assert.notEqual(actual, input);
    assert.notEqual(actual.points, input.points);
    input.points[0].lat = 0;
    assert.equal(actual.points[0].lat, 55.75);
    assert.ok(Object.isFrozen(actual));
    assert.ok(Object.isFrozen(actual.points));
});

test('preserves saved route identity without unrelated fields', () => {
    const actual = Navigation.validatePlannedRoute(route({
        source: 'saved',
        savedRouteId: 'route-123',
        token: 'secret',
        userId: 'user-1'
    }));

    assert.deepEqual(Object.keys(actual).sort(), [
        'distanceKm', 'name', 'points', 'savedRouteId', 'source'
    ]);
    assert.equal(actual.savedRouteId, 'route-123');
});

for (const [name, point] of [
    ['NaN latitude', { lat: NaN, lng: 0 }],
    ['infinite latitude', { lat: Infinity, lng: 0 }],
    ['latitude above range', { lat: 91, lng: 0 }],
    ['longitude below range', { lat: 0, lng: -181 }]
]) {
    test(`rejects ${name}`, () => {
        assert.equal(Navigation.validatePlannedRoute(route({
            points: [point, { lat: 0, lng: 1 }]
        })), null);
    });
}

test('rejects fewer than two points and non-positive declared distance', () => {
    assert.equal(Navigation.validatePlannedRoute(route({
        points: [{ lat: 0, lng: 0 }]
    })), null);
    assert.equal(Navigation.validatePlannedRoute(route({ distanceKm: 0 })), null);
    assert.equal(Navigation.validatePlannedRoute(route({ distanceKm: Infinity })), null);
});

test('builds cumulative distance for a two-point route', () => {
    const result = Navigation.buildCumulativeDistances([
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0.001 }
    ]);

    assert.equal(result.cumulativeM[0], 0);
    assert.ok(result.totalM > 110 && result.totalM < 112);
    assert.equal(result.cumulativeM[1], result.totalM);
});

test('repeated neighboring points keep cumulative distance finite', () => {
    const result = Navigation.buildCumulativeDistances([
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0.001 }
    ]);

    assert.deepEqual(result.cumulativeM.slice(0, 2), [0, 0]);
    assert.ok(Number.isFinite(result.totalM));
    assert.ok(result.totalM > 110);
});

test('projects a point onto the middle of a segment', () => {
    const projection = Navigation.projectPointToSegment(
        { lat: 0.001, lng: 0.001 },
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0.002 }
    );

    assert.ok(Math.abs(projection.t - 0.5) < 0.001);
    assert.ok(Math.abs(projection.lat) < 0.00001);
    assert.ok(Math.abs(projection.lng - 0.001) < 0.00001);
    assert.ok(projection.distanceM > 110 && projection.distanceM < 112);
});

test('projects safely onto a degenerate segment', () => {
    const projection = Navigation.projectPointToSegment(
        { lat: 0.001, lng: 0 },
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0 }
    );

    assert.equal(projection.t, 0);
    assert.ok(Number.isFinite(projection.distanceM));
});

test('handles a long route without non-finite cumulative values', () => {
    const points = Array.from({ length: 5000 }, (_, index) => ({
        lat: 55.75 + index * 0.000001,
        lng: 37.61 + index * 0.000001
    }));
    const result = Navigation.buildCumulativeDistances(points);

    assert.equal(result.cumulativeM.length, points.length);
    assert.ok(result.cumulativeM.every(Number.isFinite));
    assert.ok(result.totalM > 0);
});

function straightRoute(pointCount = 11) {
    return route({
        name: 'Прямая',
        points: Array.from({ length: pointCount }, (_, index) => ({
            lat: 0,
            lng: index * 0.001
        })),
        distanceKm: (pointCount - 1) * 0.1112
    });
}

function gps(lat, lng, accuracy = 5, timestamp = 1000) {
    return { lat, lng, accuracy, timestamp };
}

test('approaching start keeps progress zero outside the accuracy-aware corridor', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(
        state,
        gps(0.001, 0, 20, 1000),
        1000
    );

    assert.equal(state.status, 'approaching_start');
    assert.equal(state.progressM, 0);
    assert.ok(state.distanceFromRouteM > 100);
});

test('entering the start corridor activates without advancing progress', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(
        state,
        gps(0.0005, 0, 10, 1000),
        1000
    );

    assert.equal(state.status, 'on_route');
    assert.equal(state.progressM, 0);
    assert.equal(state.matchedSegmentIndex, 0);
});

test('first point on a closed route does not match the finish', () => {
    const loop = route({
        name: 'Замкнутый круг',
        points: [
            { lat: 0, lng: 0 },
            { lat: 0, lng: 0.005 },
            { lat: 0.005, lng: 0.005 },
            { lat: 0.005, lng: 0 },
            { lat: 0.00001, lng: 0 }
        ],
        distanceKm: 2.2
    });
    let state = Navigation.createNavigationState(loop);
    state = Navigation.updateNavigationState(state, gps(0, 0, 5), 1000);

    assert.equal(state.progressM, 0);
    assert.equal(state.matchedSegmentIndex, 0);
    assert.notEqual(state.status, 'completed');
});

test('progress is monotonic and remaining distance decreases', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    state = Navigation.updateNavigationState(
        state,
        gps(0, 0.003, 5, 31000),
        31000,
        { previousAcceptedAt: 1000 }
    );
    const advanced = state;
    state = Navigation.updateNavigationState(state, gps(0, 0.0025, 5, 32000), 32000);

    assert.ok(advanced.progressM > 300);
    assert.equal(state.progressM, advanced.progressM);
    assert.ok(advanced.remainingM < Navigation.buildCumulativeDistances(
        straightRoute().points
    ).totalM);
});

test('progress rejects a large unrealistic forward jump', () => {
    let state = Navigation.createNavigationState(straightRoute(101));
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    state = Navigation.updateNavigationState(
        state,
        gps(0, 0.05, 5, 2000),
        2000,
        { previousAcceptedAt: 1000 }
    );

    assert.equal(state.progressM, 0);
    assert.equal(state.matchedSegmentIndex, 0);
});

test('off route requires three samples and freezes unsuitable progress', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    state = Navigation.updateNavigationState(state, gps(0.001, 0.0015, 0, 2000), 2000);
    assert.equal(state.status, 'on_route');
    assert.equal(state.offRouteSamples, 1);
    assert.equal(state.progressM, 0);
    state = Navigation.updateNavigationState(state, gps(0.001, 0.0015, 0, 3000), 3000);
    assert.equal(state.status, 'on_route');
    state = Navigation.updateNavigationState(state, gps(0.001, 0.0015, 0, 4000), 4000);

    assert.equal(state.status, 'off_route');
    assert.equal(state.progressM, 0);
});

test('one GPS outlier does not switch to off route', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    state = Navigation.updateNavigationState(state, gps(0.001, 0.0015, 0, 2000), 2000);
    state = Navigation.updateNavigationState(state, gps(0, 0.0015, 5, 3000), 3000);

    assert.equal(state.status, 'on_route');
    assert.equal(state.offRouteSamples, 0);
});

test('GPS accuracy reduces effective deviation', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    for (let index = 0; index < 3; index += 1) {
        state = Navigation.updateNavigationState(
            state,
            gps(0.0008, 0.0015, 40, 2000 + index * 1000),
            2000 + index * 1000
        );
    }

    assert.equal(state.status, 'on_route');
    assert.equal(state.offRouteSamples, 0);
});

test('return to route requires two samples', () => {
    let state = Navigation.createNavigationState(straightRoute());
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    for (let index = 0; index < 3; index += 1) {
        state = Navigation.updateNavigationState(
            state,
            gps(0.001, 0.0015, 0, 2000 + index * 1000),
            2000 + index * 1000
        );
    }
    state = Navigation.updateNavigationState(state, gps(0, 0.0015, 5, 5000), 5000);
    assert.equal(state.status, 'off_route');
    state = Navigation.updateNavigationState(state, gps(0, 0.0016, 5, 6000), 6000);

    assert.equal(state.status, 'on_route');
    assert.equal(state.onRouteSamples, 0);
});

test('completion requires 98 percent, finish corridor, and start activation', () => {
    const planned = straightRoute();
    let state = Navigation.createNavigationState(planned);
    state = Navigation.updateNavigationState(state, gps(0, 0, 5, 1000), 1000);
    state = Navigation.updateNavigationState(
        state,
        gps(0, 0.0089, 5, 101000),
        101000,
        { previousAcceptedAt: 1000 }
    );
    state = Navigation.updateNavigationState(
        state,
        gps(0, 0.0097, 5, 102000),
        102000,
        { previousAcceptedAt: 101000 }
    );
    assert.notEqual(state.status, 'completed');
    state = Navigation.updateNavigationState(state, gps(0, 0.01, 5, 103000), 103000);

    assert.equal(state.status, 'completed');
    assert.equal(state.completedAt, 103000);
    const completed = Navigation.updateNavigationState(
        state,
        gps(0, 0.0099, 5, 103000),
        104000
    );
    assert.equal(completed.completedAt, 103000);
    assert.equal(completed.progressM, state.progressM);
});

test('closed route does not complete near its start before progress', () => {
    const loop = route({
        points: [
            { lat: 0, lng: 0 },
            { lat: 0, lng: 0.005 },
            { lat: 0.005, lng: 0.005 },
            { lat: 0.005, lng: 0 },
            { lat: 0.00001, lng: 0 }
        ],
        distanceKm: 2.2
    });
    let state = Navigation.createNavigationState(loop);
    state = Navigation.updateNavigationState(state, gps(0, 0, 5), 1000);

    assert.equal(state.status, 'on_route');
    assert.equal(state.progressM, 0);
});

test('restores safe navigation and rejects corrupted state', () => {
    const original = Navigation.createNavigationState(straightRoute());
    const restored = Navigation.restoreNavigationState(original);

    assert.deepEqual(restored, original);
    assert.notEqual(restored, original);
    assert.equal(Navigation.restoreNavigationState({
        ...original,
        progressM: Infinity
    }), null);
    assert.equal(Navigation.restoreNavigationState({
        ...original,
        status: 'broken'
    }), null);
});
