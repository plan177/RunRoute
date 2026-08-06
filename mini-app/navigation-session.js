(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.RunRouteNavigation = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const EARTH_RADIUS_M = 6371000;
    const SOURCES = Object.freeze(['auto', 'manual', 'saved']);

    function finite(value) {
        return typeof value === 'number' && Number.isFinite(value);
    }

    function validCoordinate(point) {
        return point && finite(point.lat) && point.lat >= -90 && point.lat <= 90 &&
            finite(point.lng) && point.lng >= -180 && point.lng <= 180;
    }

    function copyPoint(point) {
        return Object.freeze({ lat: point.lat, lng: point.lng });
    }

    function validatePlannedRoute(value) {
        if (!value || !SOURCES.includes(value.source) ||
            typeof value.name !== 'string' ||
            !Array.isArray(value.points) || value.points.length < 2 ||
            !finite(value.distanceKm) || value.distanceKm <= 0) {
            return null;
        }
        if (value.source === 'saved' &&
            (typeof value.savedRouteId !== 'string' || !value.savedRouteId)) {
            return null;
        }
        if (value.savedRouteId !== null && value.source !== 'saved') return null;
        if (!value.points.every(validCoordinate)) return null;

        const points = Object.freeze(value.points.map(copyPoint));
        return Object.freeze({
            source: value.source,
            savedRouteId: value.source === 'saved' ? value.savedRouteId : null,
            name: value.name,
            points,
            distanceKm: value.distanceKm
        });
    }

    function toRadians(value) {
        return value * Math.PI / 180;
    }

    function distanceM(first, second) {
        if (!validCoordinate(first) || !validCoordinate(second)) return NaN;
        const dLat = toRadians(second.lat - first.lat);
        const dLng = toRadians(second.lng - first.lng);
        const lat1 = toRadians(first.lat);
        const lat2 = toRadians(second.lat);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
        return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function buildCumulativeDistances(points) {
        if (!Array.isArray(points) || points.length === 0 ||
            !points.every(validCoordinate)) {
            return { cumulativeM: [], totalM: 0 };
        }
        const cumulativeM = [0];
        for (let index = 1; index < points.length; index += 1) {
            const segmentM = distanceM(points[index - 1], points[index]);
            cumulativeM.push(cumulativeM[index - 1] +
                (finite(segmentM) ? segmentM : 0));
        }
        return {
            cumulativeM,
            totalM: cumulativeM[cumulativeM.length - 1]
        };
    }

    function projectPointToSegment(point, start, end) {
        if (!validCoordinate(point) || !validCoordinate(start) ||
            !validCoordinate(end)) return null;

        const referenceLat = toRadians((start.lat + end.lat + point.lat) / 3);
        const xScale = EARTH_RADIUS_M * Math.cos(referenceLat) * Math.PI / 180;
        const yScale = EARTH_RADIUS_M * Math.PI / 180;
        const endX = (end.lng - start.lng) * xScale;
        const endY = (end.lat - start.lat) * yScale;
        const pointX = (point.lng - start.lng) * xScale;
        const pointY = (point.lat - start.lat) * yScale;
        const lengthSquared = endX * endX + endY * endY;
        const rawT = lengthSquared === 0 ? 0 :
            (pointX * endX + pointY * endY) / lengthSquared;
        const t = Math.max(0, Math.min(1, rawT));
        const projected = {
            lat: start.lat + (end.lat - start.lat) * t,
            lng: start.lng + (end.lng - start.lng) * t
        };
        return {
            lat: projected.lat,
            lng: projected.lng,
            t,
            distanceM: distanceM(point, projected)
        };
    }

    function routeMetrics(route) {
        const validRoute = validatePlannedRoute(route);
        if (!validRoute) return null;
        const distances = buildCumulativeDistances(validRoute.points);
        if (!finite(distances.totalM) || distances.totalM <= 0) return null;
        return { route: validRoute, ...distances };
    }

    function candidateBounds(metrics, state) {
        const lastSegmentIndex = metrics.route.points.length - 2;
        if (state.status === 'approaching_start') {
            let endIndex = 0;
            while (endIndex < lastSegmentIndex && endIndex < 49 &&
                metrics.cumulativeM[endIndex + 1] <= 250) {
                endIndex += 1;
            }
            return { startIndex: 0, endIndex };
        }
        return {
            startIndex: Math.max(0, state.matchedSegmentIndex - 3),
            endIndex: Math.min(lastSegmentIndex, state.matchedSegmentIndex + 200)
        };
    }

    function findNearestProjection(route, point, options) {
        const metrics = routeMetrics(route);
        if (!metrics || !validCoordinate(point)) return null;
        const state = options && options.state ? options.state : {
            status: 'approaching_start',
            matchedSegmentIndex: 0
        };
        const bounds = candidateBounds(metrics, state);
        let nearest = null;
        for (let index = bounds.startIndex; index <= bounds.endIndex; index += 1) {
            const projection = projectPointToSegment(
                point,
                metrics.route.points[index],
                metrics.route.points[index + 1]
            );
            if (!projection) continue;
            const segmentM = metrics.cumulativeM[index + 1] -
                metrics.cumulativeM[index];
            const progressM = metrics.cumulativeM[index] + segmentM * projection.t;
            if (!nearest || projection.distanceM < nearest.distanceFromRouteM) {
                nearest = {
                    ...projection,
                    segmentIndex: index,
                    progressM,
                    distanceFromRouteM: projection.distanceM
                };
            }
        }
        return nearest;
    }

    function createNavigationState(route) {
        const metrics = routeMetrics(route);
        if (!metrics) return null;
        return {
            route: metrics.route,
            progressM: 0,
            remainingM: metrics.totalM,
            matchedSegmentIndex: 0,
            distanceFromRouteM: distanceM(
                metrics.route.points[0],
                metrics.route.points[0]
            ),
            status: 'approaching_start',
            offRouteSamples: 0,
            onRouteSamples: 0,
            completedAt: null
        };
    }

    function safeAccuracy(point) {
        return finite(point.accuracy) && point.accuracy >= 0 ? point.accuracy : 0;
    }

    function copyState(state, changes) {
        return {
            route: state.route,
            progressM: state.progressM,
            remainingM: state.remainingM,
            matchedSegmentIndex: state.matchedSegmentIndex,
            distanceFromRouteM: state.distanceFromRouteM,
            status: state.status,
            offRouteSamples: state.offRouteSamples,
            onRouteSamples: state.onRouteSamples,
            completedAt: state.completedAt,
            ...changes
        };
    }

    function updateNavigationState(value, point, acceptedAt, options) {
        const state = restoreNavigationState(value);
        if (!state || !validCoordinate(point) || !finite(acceptedAt)) return state;
        if (state.status === 'completed') return state;

        const metrics = routeMetrics(state.route);
        const accuracyM = safeAccuracy(point);
        const firstDistanceM = distanceM(point, metrics.route.points[0]);
        if (state.status === 'approaching_start' &&
            Math.max(0, firstDistanceM - accuracyM) > 50) {
            const projection = findNearestProjection(state.route, point, { state });
            return copyState(state, {
                distanceFromRouteM: projection ?
                    projection.distanceFromRouteM : state.distanceFromRouteM
            });
        }
        if (state.status === 'approaching_start') {
            return copyState(state, {
                progressM: 0,
                remainingM: metrics.totalM,
                matchedSegmentIndex: 0,
                distanceFromRouteM: firstDistanceM,
                status: 'on_route',
                offRouteSamples: 0,
                onRouteSamples: 0
            });
        }

        const projection = findNearestProjection(state.route, point, { state });
        if (!projection) return state;
        const previousAcceptedAt = options && finite(options.previousAcceptedAt) ?
            options.previousAcceptedAt : acceptedAt;
        const elapsedSeconds = Math.max(0, (acceptedAt - previousAcceptedAt) / 1000);
        const maxForwardM = Math.max(
            200,
            Math.min(1000, elapsedSeconds * 12 + accuracyM)
        );
        if (projection.progressM > state.progressM + maxForwardM) return state;

        const effectiveDeviationM = Math.max(
            0,
            projection.distanceFromRouteM - accuracyM
        );
        let status = state.status;
        let offRouteSamples = state.offRouteSamples;
        let onRouteSamples = state.onRouteSamples;
        let allowProgress = status !== 'off_route' && effectiveDeviationM <= 60;

        if (status === 'off_route') {
            offRouteSamples = 0;
            if (effectiveDeviationM < 35) {
                onRouteSamples += 1;
                if (onRouteSamples >= 2) {
                    status = 'on_route';
                    onRouteSamples = 0;
                    allowProgress = true;
                }
            } else {
                onRouteSamples = 0;
            }
        } else {
            onRouteSamples = 0;
            if (effectiveDeviationM > 60) {
                offRouteSamples += 1;
                allowProgress = false;
                if (offRouteSamples >= 3) {
                    status = 'off_route';
                    offRouteSamples = 0;
                }
            } else {
                offRouteSamples = 0;
            }
        }

        const progressM = allowProgress ?
            Math.max(state.progressM, projection.progressM) : state.progressM;
        const remainingM = Math.max(0, metrics.totalM - progressM);
        const finishDistanceM = distanceM(
            point,
            metrics.route.points[metrics.route.points.length - 1]
        );
        if (status === 'on_route' &&
            progressM / metrics.totalM >= 0.98 &&
            Math.max(0, finishDistanceM - accuracyM) <= 50) {
            status = 'completed';
        }

        return copyState(state, {
            progressM,
            remainingM,
            matchedSegmentIndex: projection.segmentIndex,
            distanceFromRouteM: projection.distanceFromRouteM,
            status,
            offRouteSamples,
            onRouteSamples,
            completedAt: status === 'completed' ? acceptedAt : null
        });
    }

    function restoreNavigationState(value) {
        if (!value) return null;
        const metrics = routeMetrics(value.route);
        const statuses = ['approaching_start', 'on_route', 'off_route', 'completed'];
        if (!metrics || !statuses.includes(value.status) ||
            !finite(value.progressM) || value.progressM < 0 ||
            !finite(value.remainingM) || value.remainingM < 0 ||
            !Number.isInteger(value.matchedSegmentIndex) ||
            value.matchedSegmentIndex < 0 ||
            value.matchedSegmentIndex >= value.route.points.length - 1 ||
            !finite(value.distanceFromRouteM) || value.distanceFromRouteM < 0 ||
            !Number.isInteger(value.offRouteSamples) || value.offRouteSamples < 0 ||
            !Number.isInteger(value.onRouteSamples) || value.onRouteSamples < 0 ||
            !(value.completedAt === null || finite(value.completedAt))) {
            return null;
        }
        if (value.status === 'completed' && value.completedAt === null) return null;
        if (value.status !== 'completed' && value.completedAt !== null) return null;
        const progressM = Math.min(metrics.totalM, value.progressM);
        return {
            route: metrics.route,
            progressM,
            remainingM: Math.max(0, metrics.totalM - progressM),
            matchedSegmentIndex: value.matchedSegmentIndex,
            distanceFromRouteM: value.distanceFromRouteM,
            status: value.status,
            offRouteSamples: value.offRouteSamples,
            onRouteSamples: value.onRouteSamples,
            completedAt: value.completedAt
        };
    }

    return Object.freeze({
        validatePlannedRoute,
        distanceBetweenPoints: distanceM,
        buildCumulativeDistances,
        projectPointToSegment,
        findNearestProjection,
        createNavigationState,
        updateNavigationState,
        restoreNavigationState
    });
});
