# Route Navigation Session Design

## Scope

The mini app will let a runner start GPS recording against an automatically
generated route, a manually generated route, or a saved route. Free GPS
recording remains available without a planned route.

The change reuses `TrackingController` for IndexedDB persistence, GPS segment
boundaries, pause and resume, reload recovery, Wake Lock handling, and system
interruptions. It does not add turn instructions, rerouting, background GPS,
backend endpoints, database migrations, or saved-route schema changes.

## State Ownership

`currentRoute` remains the completed route produced from recorded GPS segments.
It may also hold a generated route before navigation starts because existing
route-building and sharing flows depend on it. Once navigation starts, the app
copies the planned route into a separate immutable `navigationRoute` snapshot.
Later changes to `currentRoute` cannot mutate the active navigation session.

The snapshot contains:

```js
{
    source: 'auto' | 'manual' | 'saved',
    savedRouteId: string | null,
    name: string,
    points: [{ lat, lng }],
    distanceKm: number
}
```

The snapshot excludes authentication data, Telegram `initData`, user IDs, and
tokens.

Each tracking session gains an optional `navigation` field:

```js
{
    route,
    progressM,
    remainingM,
    matchedSegmentIndex,
    distanceFromRouteM,
    status,
    offRouteSamples,
    onRouteSamples,
    completedAt
}
```

Free tracking stores `navigation: null`.

## Navigation Module

`mini-app/navigation-session.js` uses the same UMD pattern as
`tracking-session.js`. Browsers access `window.RunRouteNavigation`; Node tests
load the module through `module.exports`.

The module owns pure functions for:

- planned-route snapshot validation and copying;
- cumulative route distance;
- projection of a GPS coordinate onto a route segment;
- candidate selection near the previous matched segment;
- monotonic progress and remaining distance;
- distance from the planned route;
- start-corridor activation;
- on-route and off-route hysteresis;
- completion detection;
- safe restoration of navigation state.

The module does not draw map layers, call geolocation, write IndexedDB, trigger
haptics, or update DOM nodes.

## Progress Matching

The module computes cumulative metres at every route point. For each accepted
GPS point it projects the point onto candidate segments and derives:

- distance along the planned route;
- remaining planned distance;
- perpendicular distance from the planned route;
- matched segment index.

It ignores non-finite coordinates and handles two-point routes, repeated
points, zero-length segments, and long routes.

Before route activation, matching searches only the initial segment window.
This prevents a GPS point near the common start and finish of a loop from
matching the final segment and producing nearly 100 percent progress.

After activation, matching uses a bounded window around
`matchedSegmentIndex`. The window permits a small backward search for GPS noise
and limits forward progress to a plausible amount per accepted sample. The
module keeps the prior progress when no suitable candidate exists. It never
decreases progress.

The first GPS point does not advance route progress. Navigation stays in
`approaching_start` until the effective distance to the first planned point is
at most 50 metres:

```text
effective start distance = max(0, measured distance - GPS accuracy)
```

GPS recording continues while the runner approaches the start.

## Off-route State

The module computes:

```text
effective deviation = max(0, distanceFromRouteM - GPS accuracy)
```

Three consecutive accepted samples above 60 metres change the state to
`off_route`. Two consecutive accepted samples below 35 metres return it to
`on_route`. Samples between the thresholds reset neither transition
prematurely and keep the stable status.

An off-route projection cannot advance progress. The app triggers Telegram
haptic feedback once when the state changes from `on_route` to `off_route`.
Missing Telegram or HapticFeedback APIs do not affect navigation.

## Planned-route Completion

Navigation becomes `completed` only after start activation and when both
conditions hold:

- progress is at least 98 percent of planned distance;
- effective distance to the final planned point is at most 50 metres.

The module sets `completedAt` once. Further GPS points remain part of the
recorded track but do not update planned-route progress. The app never stops
GPS recording when navigation reaches `completed`; the runner must press
`Завершить`.

## TrackingController Integration

`TrackingController.start()` accepts an optional validated navigation
snapshot. Its start guard prevents duplicate sessions, `watchPosition` calls,
and Wake Lock requests.

The controller applies navigation updates only after its existing GPS filters
accept a point. It persists the updated navigation state and GPS segments in
the same active-session object and through the existing serialized save
pipeline.

Pause leaves navigation unchanged and stops GPS through the existing flow.
Resume retains progress and opens a new GPS segment. Reload and system
interruption restore the planned route and recorded segments, then use the
controller's current segment-boundary rules so a GPS gap never becomes a
connecting line.

The session version increases only if the stored shape requires it. Validation
migrates a valid version-1 free-tracking session to the new version with
`navigation: null`. If a session has valid GPS data and invalid navigation
data, validation discards the navigation data and restores the session as free
tracking. It does not delete valid GPS segments.

## Start Flows

A shared `startNavigationSession()` function handles auto, manual, opened
saved, and directly started saved routes. It performs these checks in order:

1. no start operation is in flight;
2. geolocation supports `watchPosition`;
3. no unfinished tracking session exists;
4. the route has at least two valid points;
5. route distance is finite and positive.

If a session exists, the app opens the existing recovery modal and does not
create another session.

Auto and manual routes show `Начать пробежку` after successful construction.
An opened saved route shows the same button. Saved-route cards retain
`Открыть` and add `Начать`; that action loads and validates route detail,
closes the calendar, draws the route, and calls the shared start function.

The explicit start path creates the snapshot before switching to track mode.
It preserves the planned route during the transition that normally clears
generated route state. Clicking the track tab still selects free-tracking mode
and never starts navigation.

The code uses `navigation` terminology. It does not use `follow`, which belongs
to social subscriptions.

## Map and Interface

The map holds separate layer ownership:

- a calm, contrasting polyline for the planned route;
- one bright polyline per recorded GPS segment;
- a current-position marker;
- a heading indicator only for finite heading values.

The app never joins recorded segments. Pause, interruption, and reload preserve
the planned layer.

Navigation track controls show the route name through `textContent`, status,
elapsed time, recorded GPS distance, planned progress, remaining distance,
meaningful deviation, and interruption count. `approaching_start` shows
distance to the start. Free tracking omits route progress and remaining
distance.

The recovery modal shows the route name, progress, remaining distance, and
navigation status when navigation data exists. Its free-tracking summary
retains existing behavior.

While a session is active, paused, or interrupted, route building, opening
another saved route, and switching to auto or manual use the existing recovery
and finish flow. They cannot silently discard session state.

## Finish and Delete

Pressing `Завершить` calls the existing `buildTrackingRoute()` path. The
recorded route contains only flattened GPS segments, uses their recorded GPS
distance, and generates GPX from those segments. Planned points and planned
distance never replace recorded output.

Successful finish clears the active IndexedDB session, navigation state, and
planned layer through the existing serialized cleanup ordering. It retains
existing save and share behavior.

If too few GPS points exist or finish fails, the controller retains the active
session. The planned route and progress remain recoverable, and the UI does not
report success.

Explicit session deletion clears the planned layer, navigation UI, recorded
segment layers, active IndexedDB entry, GPS watch, and Wake Lock. It uses the
existing generation and pending-save protections.

## Testing

Node tests import the production navigation module. They cover validation,
geometry, progress constraints, start activation, hysteresis, completion, and
restoration. Tracking tests exercise the real controller with navigation
present and absent. Production integration tests inspect or execute the actual
browser integration rather than copying navigation functions into test files.

The lifecycle test opens a loop, starts navigation, activates near the start,
advances, leaves and returns to the route, interrupts and restores the
session, reaches planned completion, records more GPS data, and finishes. It
asserts that the resulting route, distance, and GPX come only from GPS
segments.

Existing tests remain intact. Final verification runs:

```text
pytest -q
node --test tests/*.test.js
```

The result must contain at least 520 passing Python tests, more than 470 passing
JavaScript tests, and zero failures.

## Repository Boundaries

The implementation changes only mini-app production files, JavaScript tests,
and feature documentation. It does not change backend code, migrations, API
contracts, calendar runs, lobby, followers, reminders, profiles, Valhalla
generation, GPS filters, GPS segment rules, IndexedDB cleanup ordering, or Wake
Lock generation protection. It adds no npm dependencies, service worker, or
external navigation API.

The product does not promise reliable background GPS tracking while the screen
is locked.
