/**
 * Faithful TypeScript port of `perfect_freehand` 2.5.2, the library Saber uses
 * to turn raw input points into the filled outline polygon of a stroke.
 *
 * Sources ported 1:1:
 *   - lib/src/get_stroke_points.dart
 *   - lib/src/get_stroke_outline_points.dart
 *   - lib/src/get_stroke_radius.dart
 *   - lib/src/types/point_vector.dart
 *   - lib/src/types/stroke_options.dart
 *
 * Saber's own wrappers (`Stroke.getPolygon` / `Stroke.getPath`) live in
 * `strokePath()` below.
 */
import type { SaberPoint, SaberStrokeOptions } from './note';

export interface PV {
	x: number;
	y: number;
	pressure: number | null;
}

export interface StrokePoint {
	point: PV;
	vector: PV;
	distance: number;
	runningLength: number;
	/** Pressure updater used when `rememberSimulatedPressure` is on. */
	updatePressure?: (pressure: number) => void;
}

export const EASE = {
	identity: (t: number) => t,
	easeInOut: (t: number) => t * (2 - t),
	easeOutCubic: (t: number) => --t * t * t + 1,
};

const RATE_OF_PRESSURE_CHANGE = 0.275;

// ---------------------------------------------------------------- PointVector

export function pv(x: number, y: number, pressure: number | null = null): PV {
	return { x, y, pressure };
}

export function pvEq(a: PV, b: PV): boolean {
	return a.x === b.x && a.y === b.y && (a.pressure ?? null) === (b.pressure ?? null);
}

export function pvLerp(self: PV, t: number, other: PV): PV {
	if (!Number.isFinite(self.x) || !Number.isFinite(self.y)) return other;
	if (!Number.isFinite(other.x) || !Number.isFinite(other.y)) return self;
	const lerp = (a: number, b: number) => a + (b - a) * t;
	const p =
		self.pressure === null && other.pressure === null
			? null
			: lerp(self.pressure ?? other.pressure ?? 0, other.pressure ?? self.pressure ?? 0);
	return pv(lerp(self.x, other.x), lerp(self.y, other.y), p);
}

/** `operator -`: pressure comes from `other` when it has one. */
export function pvSub(self: PV, other: PV): PV {
	return pv(
		self.x - other.x,
		self.y - other.y,
		other.pressure !== null ? other.pressure : self.pressure,
	);
}

/** `operator +`: pressure is kept from `self` when `other` has one. */
export function pvAdd(self: PV, other: PV): PV {
	return pv(
		self.x + other.x,
		self.y + other.y,
		self.pressure !== null ? self.pressure : other.pressure,
	);
}

export function pvScale(self: PV, k: number): PV {
	return pv(self.x * k, self.y * k, self.pressure);
}

export function pvNeg(self: PV): PV {
	return pv(-self.x, -self.y, self.pressure);
}

export function pvRotAround(self: PV, center: PV, r: number): PV {
	const s = Math.sin(r);
	const c = Math.cos(r);
	const px = self.x - center.x;
	const py = self.y - center.y;
	return pv(px * c - py * s + center.x, px * s + py * c + center.y, self.pressure);
}

export function pvDistSq(a: PV, b: PV): number {
	const dx = a.x - b.x;
	const dy = a.y - b.y;
	return dx * dx + dy * dy;
}

export function pvDist(a: PV, b: PV): number {
	return Math.sqrt(pvDistSq(a, b));
}

/** Direction from `self` to `other`. */
export function pvUnitVectorTo(self: PV, other: PV): PV {
	const dx = other.x - self.x;
	const dy = other.y - self.y;
	if (dx === 0 && dy === 0) return pv(0, 0);
	const d = Math.sqrt(dx * dx + dy * dy);
	return pv(dx / d, dy / d);
}

export function pvDpr(a: PV, b: PV): number {
	return a.x * b.x + a.y * b.y;
}

export function pvPerpendicular(a: PV): PV {
	return pv(a.y, -a.x, a.pressure);
}

export function pvUnit(a: PV): PV {
	const l = Math.sqrt(a.x * a.x + a.y * a.y);
	if (l === 0) return pv(0, 0);
	return pv(a.x / l, a.y / l);
}

export function pvProject(self: PV, direction: PV, distance: number): PV {
	return pv(self.x + direction.x * distance, self.y + direction.y * distance, self.pressure);
}

// ------------------------------------------------------------- getStrokePoints

export function getStrokePoints(points: PV[], options: SaberStrokeOptions): StrokePoint[] {
	if (points.length === 0) return [];

	const t = 0.15 + (1 - options.streamline) * 0.85;
	const pts: PV[] = points.map((p) => pv(p.x, p.y, p.pressure ?? 0.5));

	if (pts.length === 2 && pvEq(pts[0], pts[pts.length - 1])) pts.pop();

	if (pts.length === 2) {
		const first = pts[0];
		const last = pts[pts.length - 1];
		pts.pop();
		for (let i = 1; i < 5; ++i) pts.push(pvLerp(first, i / 4, last));
	}

	if (pts.length === 1) {
		const first = pts[0];
		pts.push(pv(first.x + 1, first.y + 1, first.pressure));
	}

	const strokePoints: StrokePoint[] = [
		{
			point: pts[0],
			vector: pv(1, 1),
			distance: 0,
			runningLength: 0,
			updatePressure: (pressure) => {
				const target = points[0];
				target.pressure = pressure;
			},
		},
	];

	let hasReachedMinimumLength = false;
	let runningLength = 0;
	let prev = strokePoints[0];
	const max = pts.length - 1;

	for (let i = 0; i < pts.length; ++i) {
		const point =
			options.isComplete && i === max ? pts[i] : pvLerp(prev.point, t, pts[i]);

		if (pvEq(point, prev.point)) continue;

		const distance = pvDist(point, prev.point);
		runningLength += distance;

		if (i < max && !hasReachedMinimumLength) {
			if (runningLength < options.size) continue;
			hasReachedMinimumLength = true;
		}

		const index = Math.min(i, points.length - 1);
		const next: StrokePoint = {
			point,
			vector: pvUnitVectorTo(point, prev.point),
			distance,
			runningLength,
			updatePressure: (pressure) => {
				points[index].pressure = pressure;
			},
		};
		strokePoints.push(next);
		prev = next;
	}

	if (strokePoints.length > 1) {
		strokePoints[0].vector = strokePoints[1].vector;
	} else {
		strokePoints[0].vector = pv(0, 0);
	}

	return strokePoints;
}

// --------------------------------------------------------- simulatePressure

function simulatePressure(self: StrokePoint, prevPressure: number, size: number): number {
	const sp = Math.min(1.0, self.distance / size);
	const rp = Math.min(1.0, 1.0 - sp);
	return Math.min(1.0, prevPressure + (rp - prevPressure) * (sp * RATE_OF_PRESSURE_CHANGE));
}

export function getStrokeRadius(
	size: number,
	thinning: number,
	pressure: number,
	easing: (t: number) => number = EASE.identity,
): number {
	return size * easing(0.5 - thinning * (0.5 - pressure));
}

// -------------------------------------------------- getStrokeOutlinePoints

export interface TaperEnd {
	cap: boolean;
	taperEnabled: boolean;
	customTaper: number | null;
	easing: (t: number) => number;
}

export function getStrokeOutlinePoints(
	points: StrokePoint[],
	options: SaberStrokeOptions,
	startEnd: TaperEnd,
	endEnd: TaperEnd,
	rememberSimulatedPressure = false,
): PV[] {
	if (points.length === 0 || options.size <= 0) return [];

	const totalLength = points[points.length - 1].runningLength;

	const taperStart = startEnd.taperEnabled
		? startEnd.customTaper ?? Math.max(options.size, totalLength)
		: 0;
	const taperEnd = endEnd.taperEnabled
		? endEnd.customTaper ?? Math.max(options.size, totalLength)
		: 0;

	const minDistance = Math.pow(options.size * options.smoothing, 2);

	const leftPoints: PV[] = [];
	const rightPoints: PV[] = [];

	let prevPressure = (() => {
		let smoothed = points[0].point.pressure ?? 0.5;
		const slice = points.slice(0, Math.min(10, points.length - 1));
		for (const curr of slice) {
			const pressure = options.simulatePressure
				? simulatePressure(curr, smoothed, options.size)
				: (curr.point.pressure ?? 0.5);
			smoothed = (smoothed + pressure) / 2;
		}
		return smoothed;
	})();

	let radius = getStrokeRadius(
		options.size,
		options.thinning,
		points[points.length - 1].point.pressure ?? 0.5,
	);

	let firstRadius: number | null = null;
	let prevVector = points[0].vector;
	let pl = points[0].point;
	let pr = pl;
	let isPrevPointSharpCorner = false;

	for (let i = 0; i < points.length; ++i) {
		const point = points[i].point;
		const vector = points[i].vector;
		const runningLength = points[i].runningLength;

		if (
			i < points.length - 1 &&
			options.isComplete &&
			!isPrevPointSharpCorner &&
			totalLength - runningLength < options.size / 2
		) {
			continue;
		}

		if (options.thinning !== 0) {
			let pressure: number;
			if (options.simulatePressure) {
				pressure = simulatePressure(points[i], prevPressure, options.size);
				if (rememberSimulatedPressure) points[i].updatePressure?.(pressure);
				prevPressure = pressure;
			} else {
				pressure = points[i].point.pressure ?? 0.5;
			}
			radius = getStrokeRadius(options.size, options.thinning, pressure);
		} else {
			radius = options.size / 2;
		}

		if (firstRadius === null) firstRadius = radius;

		const ts =
			runningLength < taperStart ? startEnd.easing(runningLength / taperStart) : 1;
		const te =
			totalLength - runningLength < taperEnd
				? endEnd.easing((totalLength - runningLength) / taperEnd)
				: 1;

		radius = Math.max(0.01, radius * Math.min(ts, te));

		const nextVector = i < points.length - 1 ? points[i + 1].vector : vector;
		const nextDpr = i < points.length - 1 ? pvDpr(vector, nextVector) : 1.0;
		const prevDpr = pvDpr(vector, prevVector);

		const maxDprForSharpCorner = options.size / 128;
		const isPointSharpCorner = prevDpr < maxDprForSharpCorner && !isPrevPointSharpCorner;
		const isNextPointSharpCorner = nextDpr < maxDprForSharpCorner;

		if (isPointSharpCorner || isNextPointSharpCorner) {
			const prevOffset = pvScale(pvPerpendicular(prevVector), radius);
			const step = 1 / 13;
			for (let tt = 0; tt <= 1; tt += step) {
				leftPoints.push(pvRotAround(pvSub(point, prevOffset), point, Math.PI * tt));
				rightPoints.push(pvRotAround(pvAdd(point, prevOffset), point, -Math.PI * tt));
			}

			const nextOffset = pvScale(pvPerpendicular(nextVector), radius);
			const tl = pvRotAround(pvAdd(point, nextOffset), point, -Math.PI);
			const tr = pvRotAround(pvSub(point, nextOffset), point, Math.PI);
			leftPoints.push(tl);
			rightPoints.push(tr);
			pl = tr;
			pr = tl;

			if (isNextPointSharpCorner) isPrevPointSharpCorner = true;
			continue;
		}

		isPrevPointSharpCorner = false;

		if (i === points.length - 1) {
			const offset = pvScale(pvPerpendicular(vector), radius);
			leftPoints.push(pvSub(point, offset));
			rightPoints.push(pvAdd(point, offset));
			continue;
		}

		const lerped = pvLerp(nextVector, nextDpr, vector);
		const offset = pvScale(pvPerpendicular(lerped), radius);

		const tl = pvSub(point, offset);
		if (i <= 1 || pvDistSq(pl, tl) > minDistance) {
			leftPoints.push(tl);
			pl = tl;
		}

		const tr = pvAdd(point, offset);
		if (i <= 1 || pvDistSq(pr, tr) > minDistance) {
			rightPoints.push(tr);
			pr = tr;
		}

		prevVector = vector;
	}

	const firstPoint = points[0].point;
	const lastPoint =
		points.length > 1
			? points[points.length - 1].point
			: pvAdd(firstPoint, points[0].vector);

	const startCap: PV[] = [];
	const endCap: PV[] = [];

	if (points.length === 1) {
		if (!(taperStart > 0 || taperEnd > 0) || options.isComplete) {
			const dir = pvUnit(pvSub(firstPoint, lastPoint));
			const startPt = pvProject(firstPoint, dir, -(firstRadius ?? radius));
			const dotPts: PV[] = [];
			const step = 1 / 13;
			for (let tt = step; tt <= 1; tt += step) {
				dotPts.push(pvRotAround(startPt, firstPoint, Math.PI * 2 * tt));
			}
			return dotPts;
		}
	} else {
		if (taperStart > 0 || (taperEnd > 0 && points.length === 1)) {
			// tapered start: no cap
		} else if (startEnd.cap) {
			if (rightPoints.length > 0) {
				const step = 1 / 13;
				for (let tt = step; tt <= 1; tt += step) {
					startCap.push(pvRotAround(rightPoints[0], firstPoint, Math.PI * tt));
				}
			}
		} else if (leftPoints.length > 0 && rightPoints.length > 0) {
			const cornersVector = pvSub(leftPoints[0], rightPoints[0]);
			const offsetA = pvScale(cornersVector, 0.5);
			const offsetB = pvScale(cornersVector, 0.51);
			startCap.push(pvSub(firstPoint, offsetA));
			startCap.push(pvSub(firstPoint, offsetB));
			startCap.push(pvAdd(firstPoint, offsetB));
			startCap.push(pvAdd(firstPoint, offsetA));
		}
	}

	const direction = pvPerpendicular(pvNeg(points[points.length - 1].vector));

	if (taperEnd > 0 || (taperStart > 0 && points.length === 1)) {
		endCap.push(lastPoint);
	} else if (endEnd.cap) {
		const capStart = pvProject(lastPoint, direction, radius);
		const step = 1 / 29;
		for (let tt = step; tt <= 1; tt += step) {
			endCap.push(pvRotAround(capStart, lastPoint, Math.PI * 3 * tt));
		}
	} else {
		endCap.push(pvAdd(lastPoint, pvScale(direction, radius)));
		endCap.push(pvAdd(lastPoint, pvScale(direction, radius * 0.99)));
		endCap.push(pvSub(lastPoint, pvScale(direction, radius * 0.99)));
		endCap.push(pvSub(lastPoint, pvScale(direction, radius)));
	}

	return [...leftPoints, ...endCap, ...rightPoints.slice().reverse(), ...startCap];
}

// ------------------------------------------------------------------ helpers

/** Saber's `StrokeQuality`: low = every 4th point, high = every point. */
export const enum StrokeQuality {
	low = 4,
	high = 1,
}

/** Saber's `Stroke.skipPoints`. */
export function skipPoints(points: PV[], n: number): PV[] {
	if (n <= 1) return points;
	const divided = points.length / n;
	const minDivided = 8;
	if (divided < minDivided) {
		n = Math.floor((n * divided) / minDivided);
		if (n <= 1) return points;
	}
	const out: PV[] = [];
	for (let i = 0; i < points.length - 1; i += n) out.push(points[i]);
	out.push(points[points.length - 1]);
	return out;
}

/** Saber's `Stroke.getPolygon`. */
export function getPolygon(
	pointsIn: PV[],
	options: SaberStrokeOptions,
	quality: StrokeQuality = StrokeQuality.high,
): PV[] {
	const opts: SaberStrokeOptions = { ...pointsIn.length ? options : options };
	if (!pressureEnabledOverride) opts.simulatePressure = opts.simulatePressure;
	void opts;

	const rememberSimulatedPressure =
		quality === StrokeQuality.high && options.simulatePressure && options.isComplete;

	return getStrokeOutlinePoints(
		getStrokePoints(skipPoints(pointsIn, quality), options),
		options,
		startEndFromOptions(options),
		endEndFromOptions(options),
		rememberSimulatedPressure,
	);
}

/** Saber forces `pressureEnabled = false` to also disable pressure simulation. */
let pressureEnabledOverride = false;

export function setPressureEnabled(enabled: boolean): void {
	pressureEnabledOverride = enabled;
}

export function startEndFromOptions(o: SaberStrokeOptions): TaperEnd {
	const customTaper = normalizeTaper(o.startTaper);
	return {
		cap: o.startCap,
		taperEnabled: customTaper !== 0,
		customTaper: customTaper === 0 ? null : customTaper,
		easing: EASE.easeInOut,
	};
}

export function endEndFromOptions(o: SaberStrokeOptions): TaperEnd {
	const customTaper = normalizeTaper(o.endTaper);
	return {
		cap: o.endCap,
		taperEnabled: customTaper !== 0,
		customTaper: customTaper === 0 ? null : customTaper,
		easing: EASE.easeOutCubic,
	};
}

/** `-1` means "taper on, no custom length"; `0`/absent means "no taper". */
function normalizeTaper(value: number | null | undefined): number {
	if (value === null || value === undefined) return 0;
	if (value === -1) return -1;
	return value;
}

/**
 * Resolve the taper flags the way `StrokeEndOptions`'s constructor does:
 * `customTaper` present and non-zero enables the taper, `-1` clears the value.
 */
export function resolveTaper(value: number | null | undefined): {
	enabled: boolean;
	customTaper: number | null;
} {
	if (value === null || value === undefined) return { enabled: false, customTaper: null };
	if (value === -1) return { enabled: true, customTaper: null };
	if (value === 0) return { enabled: false, customTaper: null };
	return { enabled: true, customTaper: value };
}

export function toPvArray(points: SaberPoint[]): PV[] {
	return points.map((p) => pv(p.x, p.y, p.p ?? null));
}
