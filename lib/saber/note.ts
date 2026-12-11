/**
 * Saber note model + parser.
 *
 * Parses both on-disk note encodings:
 *   - `.sbn2`  BSON document  (current, `Editor.extension`)
 *   - `.sbn`   UTF-8 JSON      (legacy, `Editor.extensionOldJson`)
 *
 * Field names follow Saber's compact `EditorCoreInfo.toJson()` schema
 * (lib/data/editor/editor_core_info.dart), version 20.
 */
import { BSON } from 'bson';

export interface SaberPoint {
	x: number;
	y: number;
	/** Pressure 0..1, or undefined when the stroke has no pressure data. */
	p?: number;
}

export interface SaberStrokeOptions {
	size: number;
	thinning: number;
	smoothing: number;
	streamline: number;
	simulatePressure: boolean;
	/** `-1` means "taper enabled, no custom length". */
	startTaper?: number | null;
	endTaper?: number | null;
	startCap: boolean;
	endCap: boolean;
	// Saber forces `isComplete = true` on load (the `f` key collides with `filled`).
	isComplete: boolean;
}

export interface SaberStroke {
	/** `null` for freehand strokes, otherwise one of the shape ids. */
	shape: string | null;
	points: SaberPoint[];
	pageIndex: number;
	toolId: string;
	pressureEnabled: boolean;
	/** ARGB as an unsigned 32-bit integer. */
	color: number;
	fillColor?: number;
	fillSeed?: { x: number; y: number };
	filled: boolean;
	drawScale: number;
	ox: number;
	oy: number;
	options: SaberStrokeOptions;
	/** Shape-specific fields (`cx`, `r`, `rl`, `v`, ...) kept verbatim. */
	raw: Record<string, any>;
}

export type SaberImageKind = 'png' | 'svg' | 'pdf' | 'link';

export interface SaberImage {
	id: number;
	/** File extension including the dot, e.g. `.png`, `.pdf`, `.svg`, `.link`. */
	ext: string;
	kind: SaberImageKind;
	pageIndex: number;
	invertible: boolean;
	/** BoxFit index: 0 fill, 1 contain, 2 cover, 3 fitWidth, 4 fitHeight, 5 none, 6 scaleDown. */
	backgroundFit: number;
	x: number;
	y: number;
	w: number;
	h: number;
	sx: number;
	sy: number;
	sw: number;
	sh: number;
	nw: number;
	nh: number;
	rotation: number;
	flipX: boolean;
	flipY: boolean;
	/** Index into the note's sidecar assets (`<note>.sbn2.<a>`). */
	assetIndex?: number;
	/** Raw bytes embedded in the note itself (clipboard / pre-v19). */
	inline?: Buffer;
	/** `{notePath}.sbn2.pdf` referenced instead of an inline asset. */
	isExternalPdf?: boolean;
	externalPdfPath?: string;
	pdfPage?: number;
	/** `.link`: extension-less path of another Saber note. */
	linkTarget?: string;
	linkName?: string;
}

export interface SaberPage {
	width: number;
	height: number;
	strokes: SaberStroke[];
	images: SaberImage[];
	/** Quill delta (`q`). */
	quill: any[];
	/** Quill block transform (`qt`), Dart Matrix4 storage (column-major, 16). */
	quillTransform?: number[];
	backgroundImage?: SaberImage;
}

export interface SaberNoteAreaGroup {
	name: string;
	pages: SaberPage[];
}

export interface SaberNote {
	version: number;
	documentType: string;
	nextImageId: number;
	/** ARGB or undefined. */
	backgroundColor?: number;
	backgroundPattern: string;
	lineHeight: number;
	lineThickness: number;
	initialPageIndex: number;
	/** `z` — the note's main pages. */
	pages: SaberPage[];
	/** `area` — optional worksheets section (v20). */
	area?: { unsorted: SaberPage[]; groups: SaberNoteAreaGroup[] };
	/** Raw decoded document, kept for round-tripping to `.sba`. */
	raw: Record<string, any>;
	/** Source bytes (BSON for `.sbn2`), used when rebuilding an `.sba`. */
	sourceBytes?: Buffer;
	/** Original format decoded from (`sbn2` or `sbn`). */
	sourceFormat?: 'sbn2' | 'sbn';
}

export interface LinkedReference {
	kind: 'noteLink' | 'externalPdf';
	/** Extension-less note path (for `noteLink`) or file path (for `externalPdf`). */
	targetPath: string;
	displayName: string;
	/** 0-based page index where the reference appears. */
	pageIndex: number;
}

const DEFAULT_PAGE_WIDTH = 1000;
const DEFAULT_PAGE_HEIGHT = 1400;
const DEFAULT_LINE_HEIGHT = 40;
const DEFAULT_LINE_THICKNESS = 3;

/** Parse a decoded BSON/JSON document into the note model. */
export function noteFromJson(json: Record<string, any>): SaberNote {
	const pages = toArray(json.z).map((p) => pageFromJson(p));
	let area: SaberNote['area'];
	if (json.area && typeof json.area === 'object') {
		area = {
			unsorted: toArray(json.area.u).map((p) => pageFromJson(p)),
			groups: toArray(json.area.g).map((g) => ({
				name: String(g?.n ?? ''),
				pages: toArray(g?.z).map((p) => pageFromJson(p)),
			})),
		};
	}

	return {
		version: num(json.v, 0),
		documentType: String(json.dt ?? 'note'),
		nextImageId: num(json.ni, 0),
		backgroundColor: typeof json.b === 'number' ? json.b : undefined,
		backgroundPattern: String(json.p ?? 'none'),
		lineHeight: num(json.l, DEFAULT_LINE_HEIGHT),
		lineThickness: num(json.lt, DEFAULT_LINE_THICKNESS),
		initialPageIndex: num(json.c, 0),
		pages,
		area,
		raw: json,
	};
}

/** Decode `.sbn2` (BSON) or `.sbn` (JSON) bytes into a note. */
export function parseNote(bytes: Buffer, filename: string): SaberNote {
	if (filename.toLowerCase().endsWith('.sbn') && !filename.toLowerCase().endsWith('.sbn2')) {
		const text = bytes.toString('utf8');
		const json = JSON.parse(text);
		// Ancient Saber versions stored a bare array at the top level.
		const note = Array.isArray(json)
			? noteFromJson({ v: 0, z: [{ s: json }] } as Record<string, any>)
			: noteFromJson(json);
		note.sourceBytes = bytes;
		note.sourceFormat = 'sbn';
		return note;
	}

	let json: Record<string, any>;
	let format: 'sbn2' | 'sbn' = 'sbn2';
	try {
		json = BSON.deserialize(bytes, { promoteBuffers: true, promoteLongs: true }) as Record<string, any>;
	} catch (err) {
		// Some very old files were JSON despite the extension.
		try {
			json = JSON.parse(bytes.toString('utf8'));
			format = 'sbn';
		} catch {
			throw new Error(`Could not decode note "${filename}" as BSON or JSON: ${(err as Error).message}`);
		}
	}
	const note = noteFromJson(json);
	note.sourceBytes = bytes;
	note.sourceFormat = format;
	return note;
}

function pageFromJson(json: Record<string, any>): SaberPage {
	const strokes = toArray(json.s).map((s) => strokeFromJson(s)).filter((s): s is SaberStroke => s !== null);
	const images = toArray(json.i).map((im) => imageFromJson(im)).filter((im): im is SaberImage => im !== null);
	const bg = json.b && typeof json.b === 'object' ? imageFromJson(json.b) ?? undefined : undefined;

	return {
		width: num(json.w, DEFAULT_PAGE_WIDTH),
		height: num(json.h, DEFAULT_PAGE_HEIGHT),
		strokes,
		images,
		quill: Array.isArray(json.q) ? json.q : [],
		quillTransform: Array.isArray(json.qt) && json.qt.length === 16 ? json.qt.map(Number) : undefined,
		backgroundImage: bg,
	};
}

function strokeFromJson(json: Record<string, any>): SaberStroke | null {
	if (!json || typeof json !== 'object') return null;

	const raw: Record<string, any> = { ...json };
	const ox = num(json.ox, 0);
	const oy = num(json.oy, 0);

	return {
		shape: typeof json.shape === 'string' ? json.shape : null,
		points: parsePoints(json.p, ox, oy),
		pageIndex: num(json.i, 0),
		toolId: String(json.ty ?? 'fountainPen'),
		pressureEnabled: json.pe === undefined ? true : Boolean(json.pe),
		color: toArgb(json.c, 0xff000000),
		fillColor: typeof json.fc === 'number' ? json.fc >>> 0 : undefined,
		fillSeed:
			typeof json.fsx === 'number' && typeof json.fsy === 'number'
				? { x: json.fsx, y: json.fsy }
				: undefined,
		filled: Boolean(json.f),
		drawScale: num(json.z, 1),
		ox,
		oy,
		options: optionsFromJson(json),
		raw,
	};
}

function optionsFromJson(json: Record<string, any>): SaberStrokeOptions {
	return {
		size: num(json.s, 16),
		thinning: num(json.t, 0.5),
		smoothing: num(json.sm, 0.5),
		streamline: num(json.sl, 0.5),
		simulatePressure: json.sp === undefined ? true : Boolean(json.sp),
		startTaper: typeof json.ts === 'number' ? json.ts : null,
		endTaper: typeof json.te === 'number' ? json.te : null,
		startCap: json.cs === undefined ? true : Boolean(json.cs),
		endCap: json.ce === undefined ? true : Boolean(json.ce),
		isComplete: true, // Saber forces this on load
	};
}

/**
 * Point decoding (`PointExtensions.fromBsonBinary`):
 *   BSON binary -> little-endian f32 pairs `(x, y)` or triples `(x, y, pressure)`.
 * Older files store `[{x, y, p}, ...]` objects instead.
 */
function parsePoints(value: any, ox: number, oy: number): SaberPoint[] {
	if (!Array.isArray(value)) return [];

	const out: SaberPoint[] = [];
	for (const entry of value) {
		if (Buffer.isBuffer(entry) || entry?.type === 'Buffer') {
			const buf: Buffer = Buffer.isBuffer(entry) ? entry : Buffer.from(entry.data);
			const floats = buf.length / 4;
			if (floats < 2) continue;
			const x = buf.readFloatLE(0) + ox;
			const y = buf.readFloatLE(4) + oy;
			if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
			if (floats >= 3) {
				// Saber writes `?pressure`, i.e. NaN when the point has none.
				const p = buf.readFloatLE(8);
				out.push(Number.isFinite(p) ? { x, y, p } : { x, y });
			} else {
				out.push({ x, y });
			}
		} else if (entry && typeof entry === 'object') {
			const x = num(entry.x, NaN) + ox;
			const y = num(entry.y, NaN) + oy;
			if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
			const p = typeof entry.p === 'number' ? entry.p : undefined;
			out.push(p === undefined ? { x, y } : { x, y, p });
		}
	}
	return out;
}

function imageFromJson(json: Record<string, any>): SaberImage | null {
	if (!json || typeof json !== 'object') return null;
	const ext = String(json.e ?? '.png').toLowerCase();

	const kind: SaberImageKind =
		ext === '.svg' ? 'svg' : ext === '.pdf' ? 'pdf' : ext === '.link' ? 'link' : 'png';

	return {
		id: num(json.id, -1),
		ext,
		kind,
		pageIndex: num(json.i, 0),
		invertible: Boolean(json.v),
		backgroundFit: num(json.f, 0),
		x: num(json.x, 0),
		y: num(json.y, 0),
		w: num(json.w, 0),
		h: num(json.h, 0),
		sx: num(json.sx, 0),
		sy: num(json.sy, 0),
		sw: num(json.sw, 0),
		sh: num(json.sh, 0),
		nw: num(json.nw, 0),
		nh: num(json.nh, 0),
		rotation: num(json.rot, 0),
		flipX: Boolean(json.fx),
		flipY: Boolean(json.fy),
		assetIndex: typeof json.a === 'number' ? json.a : undefined,
		inline: json.b ? toBuffer(json.b) : undefined,
		isExternalPdf: Boolean(json.epdf),
		externalPdfPath: typeof json.epath === 'string' ? json.epath : undefined,
		pdfPage: typeof json.pdfi === 'number' ? json.pdfi : undefined,
		linkTarget: typeof json.l === 'string' ? json.l : undefined,
		linkName: typeof json.n === 'string' ? json.n : undefined,
	};
}

/** Every page of the note: main pages first, then area pages. */
export function allPages(note: SaberNote): SaberPage[] {
	const out = [...note.pages];
	if (note.area) {
		out.push(...note.area.unsorted);
		for (const group of note.area.groups) out.push(...group.pages);
	}
	return out;
}

/** Total page count including the optional `area` section. */
export function pageCount(note: SaberNote): number {
	return allPages(note).length;
}

/** True when a page has no strokes, images, background image, or non-whitespace Quill text. */
export function isPageEmpty(page: SaberPage): boolean {
	if (page.strokes.length > 0) return false;
	if (page.images.length > 0) return false;
	if (page.backgroundImage) return false;
	for (const op of page.quill) {
		if (typeof op?.insert === 'string' && op.insert.trim().length > 0) return false;
	}
	return true;
}

/** Extract all linked Saber notes (`.link` cards) and external PDFs referenced on the given pages. */
export function extractLinkedReferences(
	note: SaberNote,
	pageIndices?: number[],
): LinkedReference[] {
	const pages = allPages(note);
	const indices = pageIndices ?? pages.map((_, idx) => idx);
	const refs: LinkedReference[] = [];
	const seen = new Set<string>();

	for (const pageIndex of indices) {
		const page = pages[pageIndex];
		if (!page) continue;
		const imgs = [...(page.backgroundImage ? [page.backgroundImage] : []), ...page.images];
		for (const img of imgs) {
			if (img.kind === 'link' && img.linkTarget) {
				const key = `noteLink:${img.linkTarget}`;
				if (!seen.has(key)) {
					seen.add(key);
					refs.push({
						kind: 'noteLink',
						targetPath: img.linkTarget,
						displayName: img.linkName || img.linkTarget.split('/').pop() || 'linked',
						pageIndex,
					});
				}
			}
			if (img.isExternalPdf && img.externalPdfPath) {
				const key = `externalPdf:${img.externalPdfPath}`;
				if (!seen.has(key)) {
					seen.add(key);
					refs.push({
						kind: 'externalPdf',
						targetPath: img.externalPdfPath,
						displayName: img.externalPdfPath.split('/').pop() || 'document.pdf',
						pageIndex,
					});
				}
			}
		}
	}

	return refs;
}

function toArray(value: any): any[] {
	return Array.isArray(value) ? value : [];
}

function num(value: any, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function toArgb(value: any, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value >>> 0 : fallback;
}

function toBuffer(value: any): Buffer | undefined {
	if (Buffer.isBuffer(value)) return value;
	if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
	return undefined;
}
