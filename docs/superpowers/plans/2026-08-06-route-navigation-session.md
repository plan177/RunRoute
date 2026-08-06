# Route Navigation Session Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add recoverable GPS navigation sessions for auto, manual, and saved planned routes while preserving free tracking and producing recorded routes only from GPS segments.

**Architecture:** A new UMD production module owns route validation, projection, progress, hysteresis, completion, and restoration as pure functions. `TrackingController` stores optional navigation state in the same IndexedDB session as GPS segments. `app.js` coordinates guarded starts, distinct Leaflet layers, recovery UI, and existing finish/delete flows.

**Tech Stack:** Browser JavaScript, Node.js `node:test`, IndexedDB, Leaflet, Telegram WebApp SDK, existing Python test suite.

## Global Constraints

- Do not change backend code, migrations, saved-route APIs, saved-route schema, calendar runs, lobby, followers, reminders, profiles, Valhalla generation, GPS filters, GPS segment rules, IndexedDB cleanup ordering, or Wake Lock generation protection.
- Do not add npm dependencies, service workers, frameworks, external routing APIs, or external navigation APIs.
- Do not use `follow` for navigation identifiers.
- Do not log coordinates, Telegram `initData`, tokens, full routes, or browser exception text.
- Render user route names with `textContent`.
- Keep free tracking operational with `navigation: null`.
- Keep GPS recording active after planned-route completion until the runner presses `Завершить`.
- Build recorded distance and GPX only from GPS segments.
- Preserve the untracked user file `docs/UI_SPEC.md`.

## Fixed Navigation Rules

Persist `navigation` with this exact public shape:

```js
{
    route: {
        source: 'auto' | 'manual' | 'saved',
        savedRouteId: string | null,
        name: string,
        points: [{ lat: number, lng: number }],
        distanceKm: number
    },
    progressM: number,
    remainingM: number,
    matchedSegmentIndex: number,
    distanceFromRouteM: number,
    status: 'approaching_start' | 'on_route' | 'off_route' | 'completed',
    offRouteSamples: number,
    onRouteSamples: number,
    completedAt: number | null
}
```

`buildCumulativeDistances(route.points).totalM` is the canonical planned
distance for progress, remaining distance, completion percentage, and search
limits. `route.distanceKm` remains immutable declared metadata for display and
saved-route compatibility. Validation requires a finite positive
`distanceKm`, but does not rescale geometry when the values differ. Restoration
recomputes cumulative geometry and clamps progress and remaining distance to
the geometry total.

Use these exact calculations and thresholds:

```text
effectiveDeviationM = max(0, distanceFromRouteM - max(0, accuracyM))
effectiveStartDistanceM = max(0, distanceToFirstPointM - max(0, accuracyM))
effectiveFinishDistanceM = max(0, distanceToLastPointM - max(0, accuracyM))
start corridor: effectiveStartDistanceM <= 50
finish corridor: effectiveFinishDistanceM <= 50
off-route candidate: effectiveDeviationM > 60
return candidate: effectiveDeviationM < 35
off-route transition: 3 consecutive off-route candidates
on-route return: 2 consecutive return candidates
completion progress: progressM / geometryTotalM >= 0.98
```

Before activation, search segment `0` onward while the segment's starting
cumulative distance is at most 250 metres, capped at the first 50 segments.
Start activation uses distance to the first route point, not nearest-segment
distance.

After activation, search from three segment indices behind
`matchedSegmentIndex` through at most 200 segment indices ahead. Reject a
candidate whose along-route distance exceeds:

```text
previousProgressM + max(200, min(1000, elapsedSeconds * 12 + accuracyM))
```

Use zero elapsed seconds when accepted timestamps do not increase. Projection
may inspect three prior segments, but persisted progress never decreases. When
no candidate meets the index and jump limits, retain the previous match,
progress, remaining distance, and distance from route.

A sample with `effectiveDeviationM > 60` never advances progress, including
the first two samples before transition to `off_route`. Progress stays frozen
while status is `off_route`. The qualifying second return sample changes
status to `on_route` and may advance progress.

Show deviation when status is `off_route` or `effectiveDeviationM >= 35`.
Display system gaps from `session.interruptionCount`; pause/resume segment
boundaries do not increment that count.

## File Structure

- Create `mini-app/navigation-session.js`: pure planned-route validation, geometry, progress state machine, and safe restoration.
- Modify `mini-app/tracking-session.js`: optional navigation state, session migration, atomic persistence, and navigation updates for accepted GPS points.
- Modify `mini-app/app.js`: guarded navigation starts, saved-route start action, recovery, map layers, status rendering, haptic transition, and lifecycle cleanup.
- Modify `mini-app/index.html`: load the new module and add navigation controls/stat nodes.
- Modify `mini-app/style.css`: distinguish planned and recorded state and style navigation statistics.
- Create `tests/navigation-session.test.js`: direct tests of the production pure module.
- Modify `tests/tracking-session.test.js`: controller persistence, migration, pause/resume, interruption, finish, and lifecycle coverage.
- Create `tests/navigation-integration.test.js`: execute production `app.js`
  handlers in a Node VM with controlled DOM, Leaflet, geolocation, Telegram,
  fetch, and IndexedDB adapters.

---

### Task 1: Planned-route validation and geometry

**Files:**
- Create: `mini-app/navigation-session.js`
- Create: `tests/navigation-session.test.js`

**Interfaces:**
- Produces: `validatePlannedRoute(route) -> immutable copied route | null`
- Produces: `buildCumulativeDistances(points) -> { cumulativeM, totalM }`
- Produces: `projectPointToSegment(point, start, end) -> { lat, lng, t, distanceM } | null`
- Produces: `findNearestProjection(routeData, gpsPoint, options) -> projection | null`
- Produces: UMD exports through `window.RunRouteNavigation` and `module.exports`

- [ ] **Step 1: Write failing validation tests**

Add Node tests that import the production module and assert:

```js
const Navigation = require('../mini-app/navigation-session.js');

test('validates and copies a planned route', () => {
    const input = {
        source: 'auto',
        savedRouteId: null,
        name: 'Круг',
        points: [{ lat: 55.75, lng: 37.61 }, { lat: 55.751, lng: 37.62 }],
        distanceKm: 0.7
    };
    const route = Navigation.validatePlannedRoute(input);
    assert.deepEqual(route, input);
    input.points[0].lat = 0;
    assert.equal(route.points[0].lat, 55.75);
});

for (const point of [
    { lat: NaN, lng: 0 },
    { lat: Infinity, lng: 0 },
    { lat: 91, lng: 0 },
    { lat: 0, lng: -181 }
]) {
    test(`rejects invalid coordinate ${JSON.stringify(point)}`, () => {
        assert.equal(Navigation.validatePlannedRoute({
            source: 'manual', savedRouteId: null, name: 'x',
            points: [point, { lat: 0, lng: 1 }], distanceKm: 1
        }), null);
    });
}
```

- [ ] **Step 2: Run the validation tests and verify RED**

Run: `node --test tests/navigation-session.test.js`

Expected: FAIL because `mini-app/navigation-session.js` or its exports do not exist.

- [ ] **Step 3: Implement validation and immutable copying**

Create the UMD wrapper, finite coordinate checks, allowed sources, optional
saved route ID normalization, point copying, positive finite distance
validation, and frozen route/points.

- [ ] **Step 4: Run validation tests and verify GREEN**

Run: `node --test tests/navigation-session.test.js`

Expected: all validation tests pass.

- [ ] **Step 5: Add failing geometry tests**

Cover cumulative metres, a two-point route, projection onto the midpoint of a
segment, repeated neighboring points, and a long synthetic route. Assert
finite results and a zero-length segment projection that does not divide by
zero.

- [ ] **Step 6: Run geometry tests and verify RED**

Run: `node --test tests/navigation-session.test.js`

Expected: FAIL because cumulative-distance and projection exports are missing.

- [ ] **Step 7: Implement geometry**

Use a local equirectangular projection around the segment latitude for segment
projection and haversine metres for returned distances. Skip invalid and
zero-length candidates without losing valid neighboring segments.

- [ ] **Step 8: Run geometry tests and verify GREEN**

Run: `node --test tests/navigation-session.test.js`

Expected: all validation and geometry tests pass.

- [ ] **Step 9: Commit**

Run:

```text
git add -- mini-app/navigation-session.js tests/navigation-session.test.js
git commit -m "feat: add navigation route geometry"
```

### Task 2: Navigation progress state machine

**Files:**
- Modify: `mini-app/navigation-session.js`
- Modify: `tests/navigation-session.test.js`

**Interfaces:**
- Consumes: validated route and cumulative distances from Task 1
- Produces: `createNavigationState(route) -> navigation`
- Produces: `updateNavigationState(navigation, gpsPoint, acceptedAt) -> navigation`
- Produces: `restoreNavigationState(value) -> navigation | null`
- Produces statuses: `approaching_start`, `on_route`, `off_route`, `completed`

- [ ] **Step 1: Write failing start and progress tests**

Create a closed loop fixture whose last point is near its first point. Assert
that:

```js
let state = Navigation.createNavigationState(loopRoute);
state = Navigation.updateNavigationState(state, {
    lat: loopRoute.points[0].lat,
    lng: loopRoute.points[0].lng,
    accuracy: 5
}, 1000);
assert.equal(state.status, 'on_route');
assert.equal(state.progressM, 0);
assert.ok(state.matchedSegmentIndex < 3);
```

Also test that a point outside the 50-metre effective start corridor keeps
`approaching_start` and `progressM === 0`.

- [ ] **Step 2: Run start tests and verify RED**

Run: `node --test tests/navigation-session.test.js`

Expected: FAIL because the state-machine exports are missing.

- [ ] **Step 3: Implement start activation and bounded matching**

Store internal route metrics only in derived local calculations, keep the
persisted public shape from the specification, search the first segment window
before activation, and search a bounded backward/forward window afterward.

- [ ] **Step 4: Run start tests and verify GREEN**

Run: `node --test tests/navigation-session.test.js`

Expected: start activation and loop protection tests pass.

- [ ] **Step 5: Add failing monotonic progress tests**

Test decreasing GPS jitter, remaining-distance reduction, preservation of the
previous value when no candidate fits, and rejection of an unrealistic jump
across most of a long route.

- [ ] **Step 6: Run progress tests and verify RED**

Run: `node --test tests/navigation-session.test.js`

Expected: FAIL on monotonic or forward-jump assertions.

- [ ] **Step 7: Implement monotonic progress constraints**

Allow exactly three segment indices of rollback for matching noise, apply the
fixed 200-index and distance-based forward limits from Fixed Navigation Rules,
retain the previous
`progressM` for rejected candidates, and calculate
`remainingM = max(0, routeDistanceM - progressM)`.

- [ ] **Step 8: Add failing hysteresis tests**

Assert three samples with effective deviation above 60 metres are required for
`off_route`, one outlier does not change status, GPS accuracy reduces effective
deviation, two samples below 35 metres are required to return, and off-route
projections do not advance progress.

- [ ] **Step 9: Implement hysteresis and verify GREEN**

Update counters only from accepted samples. Reset the opposite counter after a
qualifying sample and preserve stable status inside the hysteresis band.

Run: `node --test tests/navigation-session.test.js`

Expected: all hysteresis tests pass.

- [ ] **Step 10: Add failing completion and restoration tests**

Assert completion requires activation, 98 percent progress, and effective
finish distance at most 50 metres. Assert a closed-loop point near the start
does not complete, `completedAt` stays unchanged after completion, and corrupt
restored navigation returns `null`.

- [ ] **Step 11: Implement completion and restoration**

Freeze progress after `completed`, set `completedAt` once from `acceptedAt`,
validate all numeric counters and statuses on restore, and rebuild a safe
copied state.

- [ ] **Step 12: Run the complete navigation module suite**

Run: `node --test tests/navigation-session.test.js`

Expected: zero failures.

- [ ] **Step 13: Commit**

Run:

```text
git add -- mini-app/navigation-session.js tests/navigation-session.test.js
git commit -m "feat: calculate planned route progress"
```

### Task 3: Tracking-session persistence and migration

**Files:**
- Modify: `mini-app/tracking-session.js`
- Modify: `tests/tracking-session.test.js`

**Interfaces:**
- Consumes: `RunRouteNavigation.restoreNavigationState`
- Changes: `createSession({ navigation })`
- Changes: `validateSession(value)` migrates version 1 and sanitizes navigation
- Preserves: serialized save queue, cleanup order, GPS filters, segments, Wake Lock generation

- [ ] **Step 1: Write failing persistence and migration tests**

Add tests for:

```js
const session = Tracking.createSession({ now: 1000, navigation });
assert.deepEqual(session.navigation.route, navigation.route);

const migrated = Tracking.validateSession(versionOneFreeSession);
assert.equal(migrated.navigation, null);

const recovered = Tracking.validateSession({
    ...validCurrentSession,
    navigation: { status: 'broken' }
});
assert.ok(recovered);
assert.equal(recovered.navigation, null);
assert.deepEqual(recovered.segments, validCurrentSession.segments);
```

Also save and reload a navigation session through the fake IndexedDB store.

- [ ] **Step 2: Run targeted tests and verify RED**

Run: `node --test tests/tracking-session.test.js`

Expected: FAIL because sessions do not contain or migrate navigation.

- [ ] **Step 3: Implement the versioned session shape**

Raise `SESSION_VERSION` to 2. Accept version 1 only through a migration path
that validates its existing GPS fields and returns version 2 with
`navigation: null`. Validate version 2 GPS data first, then sanitize invalid
navigation to `null`.

- [ ] **Step 4: Run persistence tests and verify GREEN**

Run: `node --test tests/tracking-session.test.js`

Expected: persistence, migration, and existing tracking tests pass.

- [ ] **Step 5: Commit**

Run:

```text
git add -- mini-app/tracking-session.js tests/tracking-session.test.js
git commit -m "feat: persist navigation with tracking sessions"
```

### Task 4: Controller navigation lifecycle

**Files:**
- Modify: `mini-app/tracking-session.js`
- Modify: `tests/tracking-session.test.js`

**Interfaces:**
- Changes: `TrackingController.start({ navigation } = {})`
- Produces: navigation update on each accepted GPS point
- Preserves: one `watchPosition`, one Wake Lock request, pause/resume segment rules

- [ ] **Step 1: Write failing controller start-guard tests**

Start twice with the same navigation snapshot and assert one stored session,
one `watchPosition`, and one Wake Lock request. Restore an unfinished session,
attempt another start, and assert the controller refuses to overwrite it.

- [ ] **Step 2: Run controller tests and verify RED**

Run: `node --test tests/tracking-session.test.js`

Expected: FAIL because `start()` does not accept navigation and lacks the new
guard assertions.

- [ ] **Step 3: Implement guarded navigation start**

Validate navigation before session creation, set an in-flight start promise
before asynchronous storage or Wake Lock work, and clear it in `finally`.
Return an explicit status that lets the UI show recovery instead of replacing
the session.

- [ ] **Step 4: Add failing accepted-point lifecycle tests**

Drive the fake geolocation callback through start activation, progress,
off-route, pause, resume, interruption, restore, completion, and continued GPS
recording. Assert pause leaves progress unchanged and resume opens a new
segment without joining the gap.

- [ ] **Step 5: Implement accepted-point navigation updates**

Call `updateNavigationState` only after the existing filter accepts a GPS point.
Assign the new navigation and GPS point to one copied session before the
existing queued persistence call.

- [ ] **Step 6: Run lifecycle tests and verify GREEN**

Run: `node --test tests/tracking-session.test.js`

Expected: all controller tests pass with no changes to filter expectations.

- [ ] **Step 7: Add failing finish-error tests**

Assert insufficient points retain the navigation session, a storage/finish
error leaves IndexedDB data intact, `buildTrackingRoute()` uses only segment
points, distance remains GPS distance, and GPX contains no planned points.

- [ ] **Step 8: Implement only required finish preservation changes**

Keep planned data outside `buildTrackingRoute()`. Do not clear session state
until the existing successful serialized finish path completes.

- [ ] **Step 9: Run tracking suite and commit**

Run: `node --test tests/tracking-session.test.js`

Expected: zero failures.

Run:

```text
git add -- mini-app/tracking-session.js tests/tracking-session.test.js
git commit -m "feat: integrate navigation tracking lifecycle"
```

### Task 5: Browser start flows for auto, manual, and saved routes

**Files:**
- Modify: `mini-app/index.html`
- Modify: `mini-app/app.js`
- Modify: `tests/calendar-utils.test.js`
- Modify: `tests/mode-utils.test.js` if the explicit navigation transition needs a pure transition flag
- Create: `tests/navigation-integration.test.js`

**Interfaces:**
- Produces: `startNavigationSession(route, metadata)`
- Produces: `startSavedRouteNavigation(routeId)`
- Maintains: `navigationRoute` separate from completed recorded `currentRoute`

- [ ] **Step 1: Write failing production integration tests**

Assert the HTML loads `navigation-session.js` before `tracking-session.js` and
`app.js`. Execute `app.js` in the Node VM harness and invoke its real
production handlers to verify:

- auto and manual completion reveal `Начать пробежку`;
- opened saved routes retain the same action;
- saved-route cards include both `Открыть` and `Начать`;
- direct saved start loads route detail once and calls the shared start;
- two clicks share one in-flight start;
- an unfinished session opens recovery and prevents a new start;
- free `Старт` passes `navigation: null`.

Do not use regex or source-text matching as proof of runtime integration.

- [ ] **Step 2: Run integration tests and verify RED**

Run: `node --test tests/calendar-utils.test.js tests/mode-utils.test.js`

Expected: FAIL because the new script, button, handlers, and guarded flow are
absent.

- [ ] **Step 3: Implement the shared guarded start**

Create the immutable snapshot before changing mode. Validate geolocation,
route points, distance, active session, and the in-flight guard. Use an
explicit transition flag or function so only navigation start preserves the
planned route during the switch to track mode.

- [ ] **Step 4: Implement saved-route start**

Reuse the existing detail URL, headers, validation, and route conversion.
Close the calendar after successful validation, display the route, and call
the shared start. Restore prior UI state on load failure without logging the
exception.

Persist and reload the saved-route snapshot. Assert `source === 'saved'`, the
exact `savedRouteId`, name, declared distance, and copied original geometry.

- [ ] **Step 5: Run integration tests and verify GREEN**

Run: `node --test tests/calendar-utils.test.js tests/mode-utils.test.js`

Expected: auto, manual, saved, double-click, recovery, and free-start tests
pass.

- [ ] **Step 6: Commit**

Run:

```text
git add -- mini-app/index.html mini-app/app.js tests/calendar-utils.test.js tests/mode-utils.test.js tests/navigation-integration.test.js
git commit -m "feat: start navigation from planned routes"
```

### Task 6: Planned and recorded map layers

**Files:**
- Modify: `mini-app/app.js`
- Modify: `mini-app/style.css`
- Modify: `tests/tracking-session.test.js`
- Modify: `tests/navigation-integration.test.js`

**Interfaces:**
- Produces: planned-route layer lifecycle independent from recorded segment layers
- Produces: heading marker update only for finite heading
- Preserves: no polyline between GPS segments

- [ ] **Step 1: Write failing layer tests**

Use the production VM integration harness to execute the real layer handlers
and assert distinct planned and recorded styles, one recorded polyline per segment,
no flattened polyline across segments, planned-layer retention on pause/resume,
and cleanup only on successful finish or explicit delete.

Assert the heading marker updates for a finite numeric heading and ignores
`null`, `NaN`, and `Infinity`.

- [ ] **Step 2: Run layer tests and verify RED**

Run: `node --test tests/*.test.js`

Expected: new layer assertions fail.

- [ ] **Step 3: Implement separate Leaflet layer ownership**

Keep `plannedRouteLayer`, `recordedSegmentLayers`, and current-position state
separate. Redraw each stored GPS segment independently on recovery. Apply a
heading rotation only when `Number.isFinite(position.coords.heading)`.

- [ ] **Step 4: Run layer tests and verify GREEN**

Run: `node --test tests/*.test.js`

Expected: new layer tests and existing map regressions pass.

- [ ] **Step 5: Commit**

Run:

```text
git add -- mini-app/app.js mini-app/style.css tests/navigation-integration.test.js tests/tracking-session.test.js
git commit -m "feat: separate planned and recorded route layers"
```

### Task 7: Navigation controls, recovery, haptic, and cleanup

**Files:**
- Modify: `mini-app/index.html`
- Modify: `mini-app/style.css`
- Modify: `mini-app/app.js`
- Modify: `tests/tracking-session.test.js`
- Modify: `tests/navigation-integration.test.js`

**Interfaces:**
- Produces: route name, navigation status, progress, remaining, deviation, and gap count UI
- Produces: one haptic call on transition to `off_route`
- Preserves: free-tracking controls without navigation statistics

- [ ] **Step 1: Write failing DOM and haptic tests**

Assert route names enter the DOM through `textContent`, free tracking hides
navigation stats, recovery includes name/progress/remaining/status, and haptic
runs once for a state transition but not subsequent off-route points. Run the
same transition without Telegram HapticFeedback and assert no error.

Assert the displayed system-gap count equals `session.interruptionCount`.
Create a pause/resume segment boundary and verify it does not increment this
count; trigger one system interruption and verify it increments once.

- [ ] **Step 2: Run UI tests and verify RED**

Run: `node --test tests/*.test.js`

Expected: new UI and haptic assertions fail.

- [ ] **Step 3: Implement navigation status rendering**

Map statuses to Russian text, show distance to start during
`approaching_start`, show deviation only when meaningful, retain elapsed time
and recorded GPS distance, and hide all navigation-only rows for free tracking.

- [ ] **Step 4: Implement transition-only haptic feedback**

Compare the previous and next navigation status in the accepted-point UI
callback. Guard every Telegram object lookup and swallow only API absence or
call failure without logging exception text.

- [ ] **Step 5: Implement recovery and delete cleanup**

Restore the planned layer before continuing GPS, redraw saved segments
independently, retain progress, and let controller resume create the next
segment. Explicit delete clears all navigation and recorded UI through the
existing controller cleanup.

- [ ] **Step 6: Run UI tests and verify GREEN**

Run: `node --test tests/*.test.js`

Expected: zero failures.

- [ ] **Step 7: Commit**

Run:

```text
git add -- mini-app/index.html mini-app/style.css mini-app/app.js tests/navigation-integration.test.js tests/tracking-session.test.js
git commit -m "feat: show recoverable navigation status"
```

### Task 8: Full lifecycle, scope audit, and release verification

**Files:**
- Modify: `tests/tracking-session.test.js`
- Modify: `README.md` only if manual verification steps need navigation coverage

**Interfaces:**
- Verifies all prior task interfaces together
- Produces no backend changes

- [ ] **Step 1: Add the complete lifecycle test**

Use production modules and the VM app harness to open a closed planned route, start, accept start
samples, advance, transition off-route and back, interrupt, restore, continue,
complete the planned route, accept additional GPS points, finish, and assert
the recorded points, GPS distance, and GPX contain only GPS segments.

Dispatch `visibilitychange` after setting the document to hidden, persist the
interrupted session, discard the first VM context to simulate a full reload,
and create a second app context against the same fake IndexedDB store. Assert
restoration of the copied planned route, progress, status, and each separate
GPS segment. Add a paused-session reload case that restores UI and route state
without calling `watchPosition`. After navigation becomes `completed`, accept
at least two more GPS points before manual finish and assert they appear in
recorded output.

- [ ] **Step 2: Run the lifecycle test and verify RED if coverage exposes a gap**

Run: `node --test tests/tracking-session.test.js`

Expected before any required correction: the new lifecycle assertion either
passes through the implemented public interfaces or fails on the exact missing
integration behavior.

- [ ] **Step 3: Correct each lifecycle gap with a red-green cycle**

For each failure, retain the failing assertion, apply the smallest production
change, and rerun `node --test tests/tracking-session.test.js` until it passes.

- [ ] **Step 4: Run JavaScript verification**

Run: `node --test tests/*.test.js`

Expected: more than 470 passing tests and zero failures.

- [ ] **Step 5: Run Python verification**

Run: `pytest -q`

Expected: at least 520 passing tests and zero failures.

- [ ] **Step 6: Audit scope and repository state**

Run:

```text
git diff --check ef58ce34662c491821e3831e072cda6b9d22413d..HEAD
git diff --name-only ef58ce34662c491821e3831e072cda6b9d22413d..HEAD
git status --short
```

Expected: no whitespace errors; no backend, migration, dependency, or user
file changes; only `docs/UI_SPEC.md` remains untracked if the user file is
still present.

- [ ] **Step 7: Commit final lifecycle coverage**

Run:

```text
git add -- tests/tracking-session.test.js tests/navigation-integration.test.js README.md
git commit -m "test: cover route navigation lifecycle"
```

Skip `README.md` in `git add` if it did not require changes.

- [ ] **Step 8: Re-run both complete suites after the final commit**

Run:

```text
pytest -q
node --test tests/*.test.js
```

Expected: Python count at least 520, JavaScript count above 470, zero failures.

- [ ] **Step 9: Refresh master comparison**

Run:

```text
git fetch origin master
git rev-list --left-right --count origin/master...HEAD
```

Expected: the first count is final `behind_by` against freshly fetched
`origin/master`.

- [ ] **Step 10: Push without force**

Run:

```text
git push -u origin feat/route-navigation-session
```

- [ ] **Step 11: Collect final report evidence**

Run:

```text
git rev-parse HEAD
git rev-list --left-right --count origin/master...HEAD
git diff --name-only ef58ce34662c491821e3831e072cda6b9d22413d..HEAD
```

Report the full SHA, test counts, `behind_by`, changed files, and compare URL:

```text
https://github.com/plan177/RunRoute/compare/ef58ce3...<full-sha>
```

The report must also confirm auto, manual, and saved-route navigation starts;
free tracking with `navigation: null`; reload recovery; separation of planned
and recorded layers; loop protection near the shared start/finish; off-route
hysteresis; manual GPS finish after navigation completion; GPS-segment-only
recorded distance and GPX; no backend changes; and no promise of guaranteed
background tracking with a locked screen.
