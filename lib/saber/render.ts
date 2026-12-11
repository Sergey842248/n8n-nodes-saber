/**
 * Builds a backend-independent display list for one note page and serialises
 * it to SVG.
 *
 * The geometry mirrors Saber's own exporters
 * (`lib/data/editor/vector_export/{pdf,png}_renderer.dart`,
 * `lib/components/canvas/_canvas_background_painter.dart`,
 * `_canvas_labels.dart`, `quill_text_content.dart`) so exports look like the
 * editor.
 *
 * Coordinates are kept in Saber/Flutter space: origin at the top left, y grows
 * downwards. The PDF backend flips y itself.
 */
import {
	SaberImage,
	SaberNote,
	SaberPage,
	SaberStroke,
	allPages,
} from './note';
import { StrokeQuality, getPolygon, type PV } from './freehand';

// --------------------------------------------------------------------- colour

export interface Rgba {
	r: number;
	g: number;
	b: number;
	/** 0..255 */
	a: number;
}

/** ARGB (as stored by Flutter `Color.toARGB32()`) -> RGBA. */
export function argbToRgba(argb: number): Rgba {
	const v = argb >>> 0;
	return {
		a: (v >>> 24) & 0xff,
		r: (v >>> 16) & 0xff,
		g: (v >>> 8) & 0xff,
		b: v & 0xff,
	};
}

export function rgba(r: number, g: number, b: number, a = 255): Rgba {
	return { r, g, b, a };
}

export function cssColor(c: Rgba): string {
	const hex = (n: number) => n.toString(16).padStart(2, '0');
	return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
}

export function colorOpacity(c: Rgba): number {
	return Math.round((c.a / 255) * 1000) / 1000;
}

// ------------------------------------------------------------------ primitives

export interface PrimRect {
	kind: 'rect';
	x: number;
	y: number;
	w: number;
	h: number;
	fill: Rgba;
}

export interface PrimLine {
	kind: 'line';
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	stroke: Rgba;
	strokeWidth: number;
}

export interface PrimPath {
	kind: 'path';
	d: string;
	fill?: Rgba;
	stroke?: Rgba;
	strokeWidth?: number;
	/** Blend mode honoured by the PDF backend; the SVG backend emits CSS. */
	blendMode?: 'darken';
	/** Applied to the fill (Saber's highlighter uses a global fill opacity). */
	fillOpacity?: number;
}

export interface PrimImage {
	kind: 'image';
	data: Buffer;
	mime: string;
	/** Full (uncropped) destination rect. */
	x: number;
	y: number;
	w: number;
	h: number;
	/** Sub-rect of the source image that is visible, if cropped. */
	clip?: { x: number; y: number; w: number; h: number };
	/** Natural pixel size of the source, used to map `clip`. */
	naturalW: number;
	naturalH: number;
	/** Radians, clockwise, around the visible rect's centre. */
	rotation: number;
	flipX: boolean;
	flipY: boolean;
	opacity?: number;
	/** 0-based page index when `mime === "application/pdf"`. */
	pdfPage?: number;
}

export interface PrimText {
	kind: 'text';
	x: number;
	y: number;
	text: string;
	size: number;
	color: Rgba;
	bold?: boolean;
	italic?: boolean;
	/** Draw a rule under the text. */
	underline?: boolean;
	strike?: boolean;
	anchor?: 'start' | 'middle' | 'end';
	/** Extra CSS font-family (monospace for Quill `code` runs). */
	mono?: boolean;
}

export type Primitive =
	| PrimRect
	| PrimLine
	| PrimPath
	| PrimImage
	| PrimText;

export interface PageRender {
	width: number;
	height: number;
	primitives: Primitive[];
}

export interface Asset {
	data: Buffer;
	mime: string;
}

export type AssetMap = Map<number, Asset>;

// ------------------------------------------------------------------ path tools

type Cmd =
	| ['M', number, number]
	| ['L', number, number]
	| ['C', number, number, number, number, number, number]
	| ['Z'];

export class PathBuilder {
	private cmds: Cmd[] = [];

	moveTo(x: number, y: number): this {
		this.cmds.push(['M', x, y]);
		return this;
	}

	lineTo(x: number, y: number): this {
		this.cmds.push(['L', x, y]);
		return this;
	}

	curveTo(
		x1: number,
		y1: number,
		x2: number,
		y2: number,
		x: number,
		y: number,
	): this {
		this.cmds.push(['C', x1, y1, x2, y2, x, y]);
		return this;
	}

	/** Quadratic Bezier, converted to an equivalent cubic segment. */
	quadTo(cx: number, cy: number, x: number, y: number): this {
		const n = this.cmds.length;
		let x0 = 0;
		let y0 = 0;
		for (let i = n - 1; i >= 0; i--) {
			const cmd = this.cmds[i];
			if (cmd[0] === 'M' || cmd[0] === 'L') {
				x0 = cmd[1];
				y0 = cmd[2];
				break;
			}
			if (cmd[0] === 'C') {
				x0 = cmd[5];
				y0 = cmd[6];
				break;
			}
		}
		const c1x = x0 + (2 / 3) * (cx - x0);
		const c1y = y0 + (2 / 3) * (cy - y0);
		const c2x = x + (2 / 3) * (cx - x);
		const c2y = y + (2 / 3) * (cy - y);
		return this.curveTo(c1x, c1y, c2x, c2y, x, y);
	}

	close(): this {
		this.cmds.push(['Z']);
		return this;
	}

	get isEmpty(): boolean {
		return this.cmds.length === 0;
	}

	/** Rotate every coordinate around `(cx, cy)` by `angleRad`. */
	rotate(cx: number, cy: number, angleRad: number): this {
		if (angleRad === 0) return this;
		const s = Math.sin(angleRad);
		const c = Math.cos(angleRad);
		const rx = (x: number, y: number): [number, number] => {
			const dx = x - cx;
			const dy = y - cy;
			return [dx * c - dy * s + cx, dx * s + dy * c + cy];
		};
		this.cmds = this.cmds.map((cmd) => {
			switch (cmd[0]) {
				case 'M':
				case 'L': {
					const [x, y] = rx(cmd[1], cmd[2]);
					return [cmd[0], x, y] as Cmd;
				}
				case 'C': {
					const [x1, y1] = rx(cmd[1], cmd[2]);
					const [x2, y2] = rx(cmd[3], cmd[4]);
					const [x, y] = rx(cmd[5], cmd[6]);
					return ['C', x1, y1, x2, y2, x, y] as Cmd;
				}
				default:
					return cmd;
			}
		});
		return this;
	}

	toSvg(): string {
		const n = (v: number) => {
			const r = Math.round(v * 100) / 100;
			return Object.is(r, -0) ? '0' : String(r);
		};
		return this.cmds
			.map((cmd) => {
				switch (cmd[0]) {
					case 'M':
						return `M${n(cmd[1])} ${n(cmd[2])}`;
					case 'L':
						return `L${n(cmd[1])} ${n(cmd[2])}`;
					case 'C':
						return `C${n(cmd[1])} ${n(cmd[2])} ${n(cmd[3])} ${n(cmd[4])} ${n(cmd[5])} ${n(cmd[6])}`;
					default:
						return 'Z';
				}
			})
			.join(' ');
	}
}

const KAPPA = 0.5522847498307936;

export function ellipsePath(
	cx: number,
	cy: number,
	rx: number,
	ry: number,
	rotationRad = 0,
): string {
	const p = new PathBuilder();
	const ox = rx * KAPPA;
	const oy = ry * KAPPA;
	p.moveTo(cx + rx, cy);
	p.curveTo(cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry);
	p.curveTo(cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy);
	p.curveTo(cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry);
	p.curveTo(cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy);
	p.close();
	p.rotate(cx, cy, rotationRad);
	return p.toSvg();
}

export function roundedRectPath(
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
	rotationRad = 0,
): string {
	const rr = Math.max(0, Math.min(r, w / 2, h / 2));
	const p = new PathBuilder();
	if (rr === 0) {
		p.moveTo(x, y).lineTo(x + w, y).lineTo(x + w, y + h).lineTo(x, y + h).close();
	} else {
		const k = rr * KAPPA;
		p.moveTo(x + rr, y);
		p.lineTo(x + w - rr, y);
		p.curveTo(x + w - rr + k, y, x + w, y + rr - k, x + w, y + rr);
		p.lineTo(x + w, y + h - rr);
		p.curveTo(x + w, y + h - rr + k, x + w - rr + k, y + h, x + w - rr, y + h);
		p.lineTo(x + rr, y + h);
		p.curveTo(x + rr - k, y + h, x, y + h - rr + k, x, y + h - rr);
		p.lineTo(x, y + rr);
		p.curveTo(x, y + rr - k, x + rr - k, y, x + rr, y);
		p.close();
	}
	p.rotate(x + w / 2, y + h / 2, rotationRad);
	return p.toSvg();
}

export function polygonPath(points: Array<[number, number]>): string {
	if (points.length === 0) return '';
	const p = new PathBuilder();
	p.moveTo(points[0][0], points[0][1]);
	for (let i = 1; i < points.length; i++) p.lineTo(points[i][0], points[i][1]);
	p.close();
	return p.toSvg();
}

/** Saber's `Stroke.smoothPathFromPolygon` (quadratic smoothing). */
export function smoothPathFromPolygon(points: PV[]): string {
	if (points.length === 0) return '';
	const p = new PathBuilder();
	p.moveTo(points[0].x, points[0].y);
	for (let i = 1; i < points.length - 1; i++) {
		const p1 = points[i];
		const p2 = points[i + 1];
		p.quadTo(p1.x, p1.y, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
	}
	p.close();
	return p.toSvg();
}

// ------------------------------------------------------------- background page

const PATTERN_PRIMARY = rgba(0, 0, 255, 255); // Colors.blue
const PATTERN_SECONDARY = rgba(255, 0, 0, 255); // Colors.red
const PATTERN_ALPHA = 0.2;
const PAPER_FALLBACK = rgba(0xfc, 0xfc, 0xfc, 255);

function patternElements(
	pattern: string,
	width: number,
	height: number,
	lineHeight: number,
): Array<{ x1: number; y1: number; x2: number; y2: number; secondary: boolean; dot: boolean }> {
	const out: Array<{
		x1: number;
		y1: number;
		x2: number;
		y2: number;
		secondary: boolean;
		dot: boolean;
	}> = [];
	const line = (
		x1: number,
		y1: number,
		x2: number,
		y2: number,
		secondary = false,
	) => out.push({ x1, y1, x2, y2, secondary, dot: false });

	const lh = Math.max(1, lineHeight);

	switch (pattern) {
		case 'none':
			break;
		case 'college':
		case 'college-rtl':
		case 'lined': {
			const startY = Math.floor(0 / lh) * lh;
			for (let y = startY; y < height; y += lh) {
				if (y < lh * 2) continue;
				if (y > height) break;
				line(0, y, width, y);
			}
			if (pattern === 'college') {
				const marginX = lh * 2;
				line(marginX, 0, marginX, height, true);
			} else if (pattern === 'college-rtl') {
				const marginX = width - lh * 2;
				line(marginX, 0, marginX, height, true);
			}
			break;
		}
		case 'grid': {
			for (let y = 0; y < height; y += lh) {
				if (y < lh * 2) continue;
				if (y > height) break;
				line(0, y, width, y);
			}
			for (let x = 0; x < width; x += lh) {
				if (x < 0) continue;
				if (x > width) break;
				line(x, lh * 2, x, height);
			}
			break;
		}
		case 'dots': {
			for (let y = 0; y <= height; y += lh) {
				if (y < lh * 2) continue;
				if (y > height) break;
				for (let x = 0; x <= width; x += lh) {
					if (x < 0) continue;
					if (x > width) break;
					out.push({ x1: x, y1: y, x2: x, y2: y, secondary: false, dot: true });
				}
			}
			break;
		}
		case 'staffs':
		case 'tablature': {
			const staffSpaces = pattern === 'staffs' ? 4 : 5;
			const staffHeight = lh * staffSpaces;
			const staffSpacing = lh * 3;
			for (
				let topOfStaff = staffSpacing - lh;
				topOfStaff + staffHeight < height;
				topOfStaff += staffHeight + staffSpacing
			) {
				for (let i = 0; i < staffSpaces + 1; i++) {
					line(lh, topOfStaff + lh * i, width - lh, topOfStaff + lh * i);
				}
				line(lh, topOfStaff, lh, topOfStaff + staffHeight);
				line(width - lh, topOfStaff, width - lh, topOfStaff + staffHeight);
			}
			break;
		}
		case 'cornell': {
			line(lh, lh * 2, width / 2 - lh / 2, lh * 2);
			line(width / 2 + lh / 2, lh * 2, width - lh, lh * 2);
			line(lh, lh * 3, width - lh, lh * 3);
			const left = width * 0.35;
			const bottom = height * 0.7;
			for (let y = 0; y < bottom; y += lh) {
				if (y < lh * 5) continue;
				if (y > bottom) break;
				line(left, y, width - lh, y);
			}
			break;
		}
		default:
			break;
	}
	return out;
}

// ------------------------------------------------------------------ images

function mimeForExt(ext: string): string {
	switch (ext.toLowerCase()) {
		case '.png':
			return 'image/png';
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.gif':
			return 'image/gif';
		case '.webp':
			return 'image/webp';
		case '.svg':
			return 'image/svg+xml';
		case '.pdf':
			return 'application/pdf';
		default:
			return 'application/octet-stream';
	}
}

/** PNG/JPEG intrinsic size, read from the header. Used for source cropping. */
export function imageSize(data: Buffer, mime: string): { w: number; h: number } | null {
	try {
		if (mime === 'image/png' && data.length > 24) {
			return { w: data.readUInt32BE(16), h: data.readUInt32BE(20) };
		}
		if (mime === 'image/jpeg') {
			let i = 2;
			while (i + 9 < data.length) {
				if (data[i] !== 0xff) {
					i++;
					continue;
				}
				const marker = data[i + 1];
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					return { h: data.readUInt16BE(i + 5), w: data.readUInt16BE(i + 7) };
				}
				i += 2 + data.readUInt16BE(i + 2);
			}
		}
	} catch {
		return null;
	}
	return null;
}

// --------------------------------------------------------------- page builder

export interface BuildOptions {
	assets?: AssetMap;
	/** Map of external PDF path -> decrypted PDF bytes (`epdf`). */
	externalPdfs?: Map<string, Buffer>;
	/** Show "n / m" in the bottom-right corner. */
	showPageIndicator?: boolean;
}

export function buildPageRender(
	note: SaberNote,
	pageIndex: number,
	options: BuildOptions = {},
): PageRender {
	const pages = allPages(note);
	const page = pages[pageIndex];
	if (!page) throw new Error(`Page ${pageIndex + 1} does not exist`);

	const width = page.width;
	const height = page.height;
	const prims: Primitive[] = [];

	const hasBackgroundImage = Boolean(page.backgroundImage);
	const paper: Rgba = hasBackgroundImage
		? rgba(255, 255, 255, 255)
		: note.backgroundColor !== undefined
			? argbToRgba(note.backgroundColor)
			: PAPER_FALLBACK;

	// 1. paper + pattern
	prims.push({ kind: 'rect', x: 0, y: 0, w: width, h: height, fill: paper });

	if (!hasBackgroundImage) {
		const elements = patternElements(
			note.backgroundPattern,
			width,
			height,
			note.lineHeight,
		);
		const thickness = note.lineThickness;
		for (const el of elements) {
			const base = el.secondary ? PATTERN_SECONDARY : PATTERN_PRIMARY;
			const mixed = alphaBlend({ ...base, a: Math.round(PATTERN_ALPHA * 255) }, paper);
			if (el.dot) {
				const r = (thickness * 4) / 3;
				prims.push({
					kind: 'path',
					d: ellipsePath(el.x1, el.y1, r, r),
					fill: mixed,
				});
			} else {
				prims.push({
					kind: 'line',
					x1: el.x1,
					y1: el.y1,
					x2: el.x2,
					y2: el.y2,
					stroke: mixed,
					strokeWidth: thickness,
				});
			}
		}
	}

	// 2. background image
	if (page.backgroundImage) {
		for (const p of imagePrimitives(page.backgroundImage, options.assets, options.externalPdfs, width, height, true)) {
			prims.push(p);
		}
	}

	// 3. images (bottom to top)
	for (const image of page.images) {
		for (const p of imagePrimitives(image, options.assets, options.externalPdfs, width, height, false)) {
			prims.push(p);
		}
	}

	// 4. highlighter strokes (below everything else, translucent)
	for (const stroke of page.strokes) {
		if (stroke.toolId === 'Highlighter') {
			for (const p of strokePrimitives(stroke)) prims.push(p);
		}
	}

	// 5. other strokes + shape labels
	const labels: Primitive[] = [];
	for (const stroke of page.strokes) {
		if (stroke.toolId === 'Highlighter') continue;
		if (stroke.toolId === 'GraphScaleLabels') continue;
		for (const p of strokePrimitives(stroke)) prims.push(p);
		for (const l of labelPrimitives(stroke)) labels.push(l);
	}
	prims.push(...labels);

	// 6. typed text (Quill)
	const textPrims = quillPrimitives(page, note, width);
	prims.push(...textPrims);

	// 7. page indicator
	if (options.showPageIndicator) {
		prims.push({
			kind: 'text',
			x: width - 5,
			y: height - 5,
			text: `${pageIndex + 1} / ${pages.length}`,
			size: 20,
			color: rgba(0x9e, 0x9e, 0x9e, 255),
			anchor: 'end',
		});
	}

	return { width, height, primitives: prims };
}

function alphaBlend(src: Rgba, dst: Rgba): Rgba {
	const a = src.a / 255;
	return {
		r: Math.round(src.r * a + dst.r * (1 - a)),
		g: Math.round(src.g * a + dst.g * (1 - a)),
		b: Math.round(src.b * a + dst.b * (1 - a)),
		a: 255,
	};
}

function imagePrimitives(
	image: SaberImage,
	assets: AssetMap | undefined,
	externalPdfs: Map<string, Buffer> | undefined,
	pageW: number,
	pageH: number,
	isBackground: boolean,
): Primitive[] {
	if (image.kind === 'link') {
		const w = image.w > 0 ? image.w : 360;
		const h = image.h > 0 ? image.h : 96;
		const x = image.x;
		const y = image.y;
		const label = image.linkName || image.linkTarget || 'Linked file';
		const cardD = roundedRectPath(x, y, w, h, 12);
		const fontSize = Math.max(12, Math.min(18, h * 0.24));
		return [
			{
				kind: 'path',
				d: cardD,
				fill: rgba(242, 244, 248, 255),
				stroke: rgba(160, 168, 180, 200),
				strokeWidth: 1.5,
			},
			{
				kind: 'text',
				x: x + 18,
				y: y + h / 2 + fontSize * 0.35,
				text: `[Link] ${label}`,
				size: fontSize,
				color: rgba(35, 42, 54, 255),
			},
		];
	}

	let data: Buffer | undefined = image.inline;
	if (!data && image.isExternalPdf && image.externalPdfPath && externalPdfs) {
		data = externalPdfs.get(image.externalPdfPath);
	}
	if (!data && image.assetIndex !== undefined && assets) {
		data = assets.get(image.assetIndex)?.data;
	}
	if (!data) return [];

	const natural = imageSize(data, mimeForExt(image.ext));
	const nw = natural?.w || image.nw || image.w || 1;
	const nh = natural?.h || image.nh || image.h || 1;

	let x = image.x;
	let y = image.y;
	let w = image.w;
	let h = image.h;

	if (isBackground) {
		// `CanvasImage` fits a background image to the page.
		const fit = image.backgroundFit;
		const srcW = image.w > 0 ? image.w : nw;
		const srcH = image.h > 0 ? image.h : nh;
		const fitted = applyBoxFit(fit, srcW, srcH, pageW, pageH);
		x = (pageW - fitted.w) / 2;
		y = (pageH - fitted.h) / 2;
		w = fitted.w;
		h = fitted.h;
	}

	if (w <= 0 || h <= 0) return [];

	// Source crop: `srcRect` (`sx, sy, sw, sh`) in natural pixels.
	let clip: PrimImage['clip'];
	if (image.sw > 0 && image.sh > 0) {
		clip = { x: image.sx, y: image.sy, w: image.sw, h: image.sh };
	}

	return [
		{
			kind: 'image',
			data,
			mime: mimeForExt(image.ext),
			x,
			y,
			w,
			h,
			clip,
			naturalW: nw,
			naturalH: nh,
			rotation: image.rotation,
			flipX: image.flipX,
			flipY: image.flipY,
			pdfPage: image.pdfPage,
		},
	];
}

function applyBoxFit(
	fit: number,
	srcW: number,
	srcH: number,
	dstW: number,
	dstH: number,
): { w: number; h: number } {
	const scale = (s: number) => ({ w: srcW * s, h: srcH * s });
	if (srcW <= 0 || srcH <= 0) return { w: dstW, h: dstH };
	switch (fit) {
		case 0: // fill
			return { w: dstW, h: dstH };
		case 1: // contain
		case 6: {
			// scaleDown
			const s = Math.min(dstW / srcW, dstH / srcH);
			return scale(fit === 6 ? Math.min(1, s) : s);
		}
		case 2: {
			// cover
			const s = Math.max(dstW / srcW, dstH / srcH);
			return scale(s);
		}
		case 3:
			return scale(dstW / srcW);
		case 4:
			return scale(dstH / srcH);
		case 5:
			return { w: srcW, h: srcH };
		default:
			return { w: dstW, h: dstH };
	}
}

// ---------------------------------------------------------------- strokes

function strokePrimitives(stroke: SaberStroke): Primitive[] {
	const shape = stroke.shape;
	if (shape) return shapePrimitives(stroke);
	return freehandPrimitives(stroke);
}

function pencilAdjusted(stroke: SaberStroke): Rgba {
	const color = argbToRgba(stroke.color);
	if (stroke.toolId !== 'Pencil') return color;
	// The pencil shader is not expressible as vector graphics; use the same
	// lightened colour the editor falls back to when zoomed out.
	const white = rgba(255, 255, 255, 255);
	const t = 0.6;
	return {
		r: Math.round(white.r + (color.r - white.r) * t),
		g: Math.round(white.g + (color.g - white.g) * t),
		b: Math.round(white.b + (color.b - white.b) * t),
		a: 255,
	};
}

function shapePrimitives(stroke: SaberStroke): Primitive[] {
	const raw = stroke.raw;
	const color = pencilAdjusted(stroke);
	const lineWidth = stroke.options.size;
	const out: Primitive[] = [];

	const strokePath = (d: string) => {
		out.push({ kind: 'path', d, stroke: color, strokeWidth: lineWidth });
	};
	const fillAndStroke = (d: string) => {
		const fill = stroke.fillColor !== undefined ? argbToRgba(stroke.fillColor) : color;
		if (stroke.filled) out.push({ kind: 'path', d, fill });
		strokePath(d);
	};

	const rot = num(raw.rot, 0);
	const rotRad = (rot * Math.PI) / 180;

	switch (stroke.shape) {
		case 'circle': {
			const cx = num(raw.cx, 0);
			const cy = num(raw.cy, 0);
			const r = num(raw.r, 0);
			const d = ellipsePath(cx, cy, r, r);
			fillAndStroke(d);
			break;
		}
		case 'ellipse': {
			const cx = num(raw.cx, 0);
			const cy = num(raw.cy, 0);
			const rx = num(raw.rx, 0);
			const ry = num(raw.ry, 0);
			fillAndStroke(ellipsePath(cx, cy, rx, ry, rotRad));
			break;
		}
		case 'rect': {
			const rl = num(raw.rl, 0);
			const rt = num(raw.rt, 0);
			const rw = num(raw.rw, 0);
			const rh = num(raw.rh, 0);
			const d = roundedRectPath(rl, rt, rw, rh, lineWidth / 4, rotRad);
			fillAndStroke(d);
			break;
		}
		case 'polygon': {
			const ox = num(raw.ox, 0);
			const oy = num(raw.oy, 0);
			const verts: Array<[number, number]> = (Array.isArray(raw.v) ? raw.v : [])
				.filter((p: any) => Array.isArray(p) && p.length >= 2)
				.map((p: any) => [num(p[0], 0) + ox, num(p[1], 0) + oy] as [number, number]);
			fillAndStroke(polygonPath(verts));
			break;
		}
		case 'table': {
			const rl = num(raw.rl, 0);
			const rt = num(raw.rt, 0);
			const rw = num(raw.rw, 0);
			const rh = num(raw.rh, 0);
			const rows = Math.max(1, Math.round(num(raw.rows, 1)));
			const cols = Math.max(1, Math.round(num(raw.cols, 1)));
			const p = new PathBuilder();
			p.moveTo(rl, rt).lineTo(rl + rw, rt).lineTo(rl + rw, rt + rh).lineTo(rl, rt + rh).close();
			for (let i = 1; i < rows; i++) {
				const y = rt + (rh * i) / rows;
				p.moveTo(rl, y).lineTo(rl + rw, y);
			}
			for (let i = 1; i < cols; i++) {
				const x = rl + (rw * i) / cols;
				p.moveTo(x, rt).lineTo(x, rt + rh);
			}
			p.rotate(rl + rw / 2, rt + rh / 2, rotRad);
			if (stroke.filled) {
				const fill = stroke.fillColor !== undefined ? argbToRgba(stroke.fillColor) : color;
				out.push({ kind: 'path', d: roundedRectPath(rl, rt, rw, rh, 0, rotRad), fill });
			}
			strokePath(p.toSvg());
			break;
		}
		case 'coordinate_system': {
			const d = coordinateSystemPath(stroke);
			strokePath(d);
			break;
		}
		default:
			// Unknown shape: fall back to the freehand outline of its points.
			return freehandPrimitives(stroke);
	}
	return out;
}

interface Quadrant {
	onLeft: boolean;
	onBottom: boolean;
}

/** `CoordinateSystemQuadrant` index -> corner flags. */
function quadrantOf(index: number | undefined): Quadrant | null {
	switch (index) {
		case 0:
			return { onLeft: true, onBottom: true }; // first: origin bottom-left
		case 1:
			return { onLeft: false, onBottom: true }; // second: bottom-right
		case 2:
			return { onLeft: false, onBottom: false }; // third: top-right
		case 3:
			return { onLeft: true, onBottom: false }; // fourth: top-left
		default:
			return null;
	}
}

function coordinateSystemPath(stroke: SaberStroke): string {
	const raw = stroke.raw;
	const rl = num(raw.rl, 0);
	const rt = num(raw.rt, 0);
	const rw = num(raw.rw, 0);
	const rh = num(raw.rh, 0);
	const rot = num(raw.rot, 0);
	const rotRad = (rot * Math.PI) / 180;
	const quadrant = quadrantOf(typeof raw.q === 'number' ? raw.q : undefined);

	const rect = {
		left: rl,
		top: rt,
		right: rl + rw,
		bottom: rt + rh,
		width: rw,
		height: rh,
	};
	const cx = rect.left + rect.width / 2;
	const cy = rect.top + rect.height / 2;
	const shortest = Math.min(rect.width, rect.height);

	const xAxisPositive = quadrant === null || quadrant.onLeft;
	const yAxisPositive = quadrant === null || quadrant.onBottom;

	const origin = !quadrant
		? { x: cx, y: cy }
		: {
				x: quadrant.onLeft ? rect.left : rect.right,
				y: quadrant.onBottom ? rect.bottom : rect.top,
			};
	const xEnd = !quadrant
		? { x: rect.right, y: cy }
		: {
				x: quadrant.onLeft ? rect.right : rect.left,
				y: quadrant.onBottom ? rect.bottom : rect.top,
			};
	const yEnd = !quadrant
		? { x: cx, y: rect.top }
		: {
				x: quadrant.onLeft ? rect.left : rect.right,
				y: quadrant.onBottom ? rect.top : rect.bottom,
			};

	const arrowLength = Math.max(4, shortest * 0.12);
	const arrowHalfWidth = arrowLength * 0.5;
	const tickLength = Math.max(3, shortest * 0.02);

	const p = new PathBuilder();
	// x axis
	p.moveTo(origin.x, origin.y).lineTo(xEnd.x, xEnd.y);
	if (xAxisPositive) {
		p.moveTo(xEnd.x - arrowLength, xEnd.y - arrowHalfWidth)
			.lineTo(xEnd.x, xEnd.y)
			.lineTo(xEnd.x - arrowLength, xEnd.y + arrowHalfWidth);
	}
	// y axis
	p.moveTo(origin.x, origin.y).lineTo(yEnd.x, yEnd.y);
	if (yAxisPositive) {
		p.moveTo(yEnd.x - arrowHalfWidth, yEnd.y + arrowLength)
			.lineTo(yEnd.x, yEnd.y)
			.lineTo(yEnd.x + arrowHalfWidth, yEnd.y + arrowLength);
	}

	if (raw.lab === true) {
		for (const tick of coordinateTicks(stroke, rect, quadrant, arrowLength, tickLength)) {
			if (tick.xAxis) {
				p.moveTo(tick.x, tick.y - tickLength).lineTo(tick.x, tick.y + tickLength);
			} else {
				p.moveTo(tick.x - tickLength, tick.y).lineTo(tick.x + tickLength, tick.y);
			}
		}
	}

	p.rotate(cx, cy, rotRad);
	return p.toSvg();
}

function coordinateTicks(
	stroke: SaberStroke,
	rect: { left: number; top: number; width: number; height: number },
	quadrant: Quadrant | null,
	arrowLength: number,
	tickLength: number,
): Array<{ x: number; y: number; xAxis: boolean; value: number }> {
	const raw = stroke.raw;
	const out: Array<{ x: number; y: number; xAxis: boolean; value: number }> = [];
	const xMin = num(raw.xlmin, 0);
	const xMax = num(raw.xlmax, 10);
	const yMin = num(raw.ylmin, 0);
	const yMax = num(raw.ylmax, 10);
	const xInt = num(raw.xlint, num(raw.lint, 1));
	const yInt = num(raw.ylint, num(raw.lint, 1));
	if (xInt <= 0 && yInt <= 0) return out;

	const xAxisPositive = quadrant ? quadrant.onLeft : true;
	const yAxisPositive = quadrant ? quadrant.onBottom : true;
	const cx = rect.left + rect.width / 2;
	const cy = rect.top + rect.height / 2;
	const origin = !quadrant
		? { x: cx, y: cy }
		: quadrant.onBottom
			? quadrant.onLeft
				? { x: rect.left, y: rect.top + rect.height }
				: { x: rect.left + rect.width, y: rect.top + rect.height }
			: quadrant.onLeft
				? { x: rect.left, y: rect.top }
				: { x: rect.left + rect.width, y: rect.top };

	const magnitude = (xAxis: boolean): number => {
		const min = xAxis ? xMin : yMin;
		const max = xAxis ? xMax : yMax;
		const positive = xAxis ? xAxisPositive : yAxisPositive;
		if (positive) return max > 0 ? max : min < 0 ? -min : 0;
		return min < 0 ? -min : max > 0 ? max : 0;
	};

	const keepTick = (value: number, xAxis: boolean): boolean => {
		if (xAxis || Math.abs(value) >= 1e-9) return true;
		// The origin tick is only emitted on the x-axis when it has one.
		if (xInt <= 0) return false;
		if (quadrant) return magnitude(true) > 0;
		if (xMax <= xMin) return false;
		const steps = Math.floor((xMax - xMin) / xInt);
		for (let i = 0; i <= steps; i++) {
			if (Math.abs(xMin + i * xInt) < 1e-9) return true;
		}
		return false;
	};

	const tickValues = (xAxis: boolean): number[] => {
		const interval = xAxis ? xInt : yInt;
		if (interval <= 0) return [];
		if (!quadrant) {
			const min = xAxis ? xMin : yMin;
			const max = xAxis ? xMax : yMax;
			if (max <= min) return [];
			const steps = Math.floor((max - min) / interval);
			const vals: number[] = [];
			for (let i = 0; i <= steps; i++) {
				const v = min + i * interval;
				if (keepTick(v, xAxis)) vals.push(v);
			}
			return vals;
		}
		const mag = magnitude(xAxis);
		if (mag <= 0) return [];
		const steps = Math.floor(mag / interval);
		const positive = xAxis ? xAxisPositive : yAxisPositive;
		const vals: number[] = [];
		for (let i = 0; i <= steps; i++) {
			const v = positive ? i * interval : -i * interval;
			if (keepTick(v, xAxis)) vals.push(v);
		}
		return vals;
	};

	const clearance = arrowLength + tickLength;
	const tickPosition = (value: number, xAxis: boolean): { x: number; y: number } => {
		if (quadrant) {
			const mag = magnitude(xAxis);
			const t = mag === 0 ? 0 : Math.abs(value) / mag;
			if (xAxis) {
				const dx = (xAxisPositive ? t : -t) * (rect.width - clearance);
				return { x: origin.x + dx, y: origin.y };
			}
			const dy = (yAxisPositive ? -t : t) * (rect.height - clearance);
			return { x: origin.x, y: origin.y + dy };
		}
		const min = xAxis ? xMin : yMin;
		const max = xAxis ? xMax : yMax;
		const t = value >= 0 ? (max === 0 ? 0 : value / max) : min === 0 ? 0 : value / -min;
		if (xAxis) return { x: cx + t * (rect.width / 2 - clearance), y: cy };
		return { x: cx, y: cy - t * (rect.height / 2 - clearance) };
	};

	for (const xAxis of [true, false]) {
		for (const value of tickValues(xAxis)) {
			const pos = tickPosition(value, xAxis);
			out.push({ x: pos.x, y: pos.y, xAxis, value });
		}
	}
	return out;
}

function labelPrimitives(stroke: SaberStroke): Primitive[] {
	const out: Primitive[] = [];
	const color = argbToRgba(stroke.color);

	if (stroke.shape === 'coordinate_system' && stroke.raw.lab === true) {
		const raw = stroke.raw;
		const rl = num(raw.rl, 0);
		const rt = num(raw.rt, 0);
		const rw = num(raw.rw, 0);
		const rh = num(raw.rh, 0);
		const rect = { left: rl, top: rt, width: rw, height: rh };
		const shortest = Math.min(rw, rh);
		const fontSize = Math.min(24, Math.max(8, shortest * 0.06));
		const tickLength = Math.max(3, shortest * 0.02);
		const quadrant = quadrantOf(typeof raw.q === 'number' ? raw.q : undefined);
		const arrowLength = Math.max(4, shortest * 0.12);
		const ticks = coordinateTicks(stroke, rect, quadrant, arrowLength, tickLength);

		for (const tick of ticks) {
			const text = formatTick(tick.value);
			const width = estimateTextWidth(text, fontSize);
			let x: number;
			let y: number;
			if (text === '0') {
				const onLeft = !quadrant || quadrant.onLeft;
				const onBottom = !quadrant || quadrant.onBottom;
				const gap = tickLength + 2;
				x = onLeft ? tick.x - width - gap : tick.x + gap;
				y = onBottom ? tick.y + gap : tick.y - fontSize - gap;
			} else if (tick.xAxis) {
				const below = !quadrant || quadrant.onBottom;
				x = tick.x - width / 2;
				y = below ? tick.y + tickLength + 2 : tick.y - fontSize - tickLength - 2;
			} else {
				const right = Boolean(quadrant && !quadrant.onLeft);
				x = right ? tick.x + tickLength + 2 : tick.x - width - tickLength - 2;
				y = tick.y - fontSize / 2;
			}
			out.push({ kind: 'text', x, y, text, size: fontSize, color });
		}
	}

	if (stroke.shape === 'graph_scale_labels' && Array.isArray(stroke.raw.labels)) {
		const fontSize = 16;
		for (const l of stroke.raw.labels) {
			out.push({
				kind: 'text',
				x: num(l?.x, 0),
				y: num(l?.y, 0),
				text: String(l?.t ?? ''),
				size: fontSize,
				color,
			});
		}
	}

	return out;
}

function formatTick(value: number): string {
	const rounded = Math.round(value * 10000) / 10000;
	return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function estimateTextWidth(text: string, size: number): number {
	// Helvetica average advance ~0.55em; good enough for label placement.
	return text.length * size * 0.55;
}

function freehandPrimitives(stroke: SaberStroke): Primitive[] {
	const points = stroke.points;
	if (points.length === 0) return [];

	const options = { ...stroke.options };
	if (!stroke.pressureEnabled) options.simulatePressure = false;
	if (stroke.toolId === 'ShapePen') {
		options.smoothing = 0;
		options.streamline = 0;
	}

	const color = stroke.filled && stroke.fillColor !== undefined
		? argbToRgba(stroke.fillColor)
		: pencilAdjusted(stroke);

	const isPointLike = isPointLikeStroke(stroke);
	const polygon = isPointLike
		? []
		: getPolygon(pointsToPv(points), options, StrokeQuality.high);

	const d = isPointLike ? dotPath(stroke) : smoothPathFromPolygon(polygon);
	if (!d) return [];

	if (stroke.toolId === 'Highlighter') {
		// Saber exports highlighters with a fixed fill opacity and a darken
		// blend, ignoring the colour's own alpha.
		return [
			{
				kind: 'path',
				d,
				fill: { ...pencilAdjusted(stroke), a: 255 },
				fillOpacity: Math.round((100 / 255) * 1000) / 1000,
				blendMode: 'darken',
			},
		];
	}

	return [{ kind: 'path', d, fill: color }];
}

function pointsToPv(points: SaberStroke['points']): PV[] {
	return points.map((p) => ({ x: p.x, y: p.y, pressure: p.p ?? null }));
}

function isPointLikeStroke(stroke: SaberStroke): boolean {
	const points = stroke.points;
	if (points.length === 0) return false;
	if (points.length === 1) return true;
	let left = points[0].x;
	let top = points[0].y;
	let right = left;
	let bottom = top;
	for (const p of points.slice(1)) {
		left = Math.min(left, p.x);
		top = Math.min(top, p.y);
		right = Math.max(right, p.x);
		bottom = Math.max(bottom, p.y);
	}
	const scale = stroke.drawScale > 0 ? stroke.drawScale : 1;
	const maxDistance = Math.max(2, stroke.options.size * 0.5) / scale;
	return right - left <= maxDistance && bottom - top <= maxDistance;
}

function dotPath(stroke: SaberStroke): string {
	const points = stroke.points;
	let left = points[0].x;
	let top = points[0].y;
	let right = left;
	let bottom = top;
	for (const p of points) {
		left = Math.min(left, p.x);
		top = Math.min(top, p.y);
		right = Math.max(right, p.x);
		bottom = Math.max(bottom, p.y);
	}
	const cx = (left + right) / 2;
	const cy = (top + bottom) / 2;

	let pressureSum = 0;
	let pressureCount = 0;
	for (const p of points) {
		if (p.p === undefined || !Number.isFinite(p.p)) continue;
		pressureSum += p.p;
		pressureCount++;
	}
	const pressure = pressureCount === 0 ? 0.5 : pressureSum / pressureCount;
	const eased = 0.5 - stroke.options.thinning * (0.5 - pressure);
	const radius = Math.max(0.5, stroke.options.size * eased);
	return ellipsePath(cx, cy, radius, radius);
}

// ------------------------------------------------------------------ quill text

interface QuillRun {
	text: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strike?: boolean;
	code?: boolean;
	color?: Rgba;
	sizeFactor?: number;
}

interface QuillPara {
	runs: QuillRun[];
	fontSize: number;
	align: 'left' | 'center' | 'right' | 'justify';
	indent: number;
	marker?: string;
	isCodeBlock: boolean;
	isQuote: boolean;
	underlineBlock: boolean;
	color?: Rgba;
}

function quillPrimitives(
	page: SaberPage,
	note: SaberNote,
	pageW: number,
): Primitive[] {
	const ops = page.quill;
	if (!Array.isArray(ops) || ops.length === 0) return [];

	const lineHeight = note.lineHeight;
	const paragraphs = parseQuillParagraphs(ops, lineHeight);
	if (paragraphs.length === 0) return [];
	if (paragraphs.every((p) => p.runs.every((r) => r.text.trim() === '') && !p.marker)) {
		return [];
	}

	const paddingLeft = lineHeight * 0.5;
	const paddingRight = lineHeight * 0.5;
	const paddingTop = lineHeight * 1.2;

	const out: Primitive[] = [];
	let y = paddingTop;

	for (const para of paragraphs) {
		const indentWidth = para.indent * lineHeight * 0.75;
		const available = Math.max(1, pageW - paddingLeft - paddingRight - indentWidth);
		const x0 = paddingLeft + indentWidth;

		const lines = layoutParagraph(para, available);

		if (para.isCodeBlock) {
			out.push({
				kind: 'rect',
				x: x0 - para.fontSize * 0.4,
				y: y - lineHeight * 0.25,
				w: available + para.fontSize * 0.8,
				h: lines.length * lineHeight + lineHeight * 0.5,
				fill: rgba(0xf4, 0xf4, 0xf4, 255),
			});
		}

		for (let li = 0; li < lines.length; li++) {
			const line = lines[li];
			let x = x0;
			if (para.align === 'center') x = x0 + (available - line.width) / 2;
			else if (para.align === 'right') x = x0 + available - line.width;

			if (para.marker && li === 0) {
				out.push({
					kind: 'text',
					x,
					y,
					text: para.marker,
					size: para.fontSize,
					color: para.color ?? rgba(0, 0, 0, 255),
					mono: para.isCodeBlock,
				});
				x += estimateTextWidth(para.marker, para.fontSize) + para.fontSize * 0.35;
			}

			for (const seg of line.segments) {
				out.push({
					kind: 'text',
					x,
					y,
					text: seg.text,
					size: para.fontSize * (seg.run.sizeFactor ?? 1),
					color: seg.run.color ?? para.color ?? rgba(0, 0, 0, 255),
					bold: seg.run.bold,
					italic: seg.run.italic,
					underline: seg.run.underline || para.underlineBlock,
					strike: seg.run.strike,
					mono: seg.run.code || para.isCodeBlock,
				});
				x += seg.width;
			}
			y += lineHeight;
		}
	}

	return out;
}

interface LayoutSegment {
	text: string;
	width: number;
	run: QuillRun;
}

interface LayoutLine {
	segments: LayoutSegment[];
	width: number;
}

function layoutParagraph(para: QuillPara, available: number): LayoutLine[] {
	const lines: LayoutLine[] = [];
	let current: LayoutLine = { segments: [], width: 0 };

	const flush = () => {
		lines.push(current);
		current = { segments: [], width: 0 };
	};

	for (const run of para.runs) {
		const size = para.fontSize * (run.sizeFactor ?? 1);
		const parts = run.text.split(/(\n)/);
		for (const part of parts) {
			if (part === '\n') {
				flush();
				continue;
			}
			if (part === '') continue;
			// Break on spaces first, then hard-break overlong words.
			const tokens = part.match(/\S+\s*|\s+/g) ?? [part];
			for (const token of tokens) {
				const w = estimateTextWidth(token, size);
				if (current.width + w > available && current.segments.length > 0) {
					flush();
				}
				if (w > available) {
					// Hard-break a token that does not fit on its own line.
					let buf = '';
					for (const ch of token) {
						const cw = estimateTextWidth(ch, size);
						if (estimateTextWidth(buf, size) + cw > available && buf) {
							current.segments.push({ text: buf, width: estimateTextWidth(buf, size), run });
							current.width += estimateTextWidth(buf, size);
							flush();
							buf = ch;
						} else {
							buf += ch;
						}
					}
					if (buf) {
						const bw = estimateTextWidth(buf, size);
						current.segments.push({ text: buf, width: bw, run });
						current.width += bw;
					}
					continue;
				}
				current.segments.push({ text: token, width: w, run });
				current.width += w;
			}
		}
	}
	flush();
	return lines;
}

function parseQuillParagraphs(ops: any[], lineHeight: number): QuillPara[] {
	const paragraphs: QuillPara[] = [];
	let runs: QuillRun[] = [];
	let blockAttrs: Record<string, any> = {};
	let orderedListIndex = 0;

	const addParagraph = () => {
		const para = buildParagraph(runs, blockAttrs, lineHeight, orderedListIndex);
		runs = [];
		paragraphs.push(para);
		if (para.marker && blockAttrs.list === 'ordered') orderedListIndex++;
		else if (blockAttrs.list !== 'ordered') orderedListIndex = 0;
	};

	for (const op of ops) {
		const insert = op?.insert;
		if (typeof insert !== 'string') continue;
		const attributes = op.attributes ?? {};
		const lines = insert.split('\n');
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].length > 0) {
				runs.push(buildRun(lines[i], attributes));
			}
			if (i < lines.length - 1) {
				blockAttrs = attributes;
				addParagraph();
			}
		}
	}
	if (runs.length > 0) addParagraph();
	return paragraphs;
}

function buildRun(text: string, attributes: Record<string, any>): QuillRun {
	const isLink = typeof attributes.link === 'string' && attributes.link.length > 0;
	const color = parseQuillColor(attributes.color);
	return {
		text,
		bold: attributes.bold === true,
		italic: attributes.italic === true,
		underline: attributes.underline === true || isLink,
		strike: attributes.strike === true,
		code: attributes.code === true || attributes.font === 'monospace',
		color,
		sizeFactor: typeof attributes.size === 'number' ? attributes.size / 100 : undefined,
	};
}

function buildParagraph(
	runs: QuillRun[],
	attributes: Record<string, any>,
	lineHeight: number,
	orderedListIndex: number,
): QuillPara {
	let fontSizeFactor = 0.7;
	let underlineBlock = false;
	switch (attributes.header) {
		case 1:
			fontSizeFactor = 1.15;
			underlineBlock = true;
			break;
		case 2:
			fontSizeFactor = 1.0;
			underlineBlock = true;
			break;
		case 3:
		case 4:
		case 5:
		case 6:
			fontSizeFactor = 0.9;
			underlineBlock = true;
			break;
		default:
			break;
	}

	let marker: string | undefined;
	switch (attributes.list) {
		case 'bullet':
			marker = '•';
			break;
		case 'ordered':
			marker = `${orderedListIndex + 1}.`;
			break;
		case 'checked':
			marker = '☑';
			break;
		case 'unchecked':
			marker = '☐';
			break;
		default:
			break;
	}

	const isQuote = attributes.blockquote === true;
	return {
		runs,
		fontSize: lineHeight * fontSizeFactor,
		align:
			attributes.align === 'center'
				? 'center'
				: attributes.align === 'right'
					? 'right'
					: attributes.align === 'justify'
						? 'justify'
						: 'left',
		indent: typeof attributes.indent === 'number' ? Math.trunc(attributes.indent) : 0,
		marker,
		isCodeBlock: attributes['code-block'] === true,
		isQuote,
		underlineBlock,
		color: isQuote ? rgba(0, 0, 0, 140) : undefined,
	};
}

function parseQuillColor(value: unknown): Rgba | undefined {
	if (typeof value !== 'string' || value === '' || value === 'inherit') return undefined;
	const hex = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value.trim());
	if (hex) {
		const digits = hex[1];
		if (digits.length === 6) {
			const n = parseInt(digits, 16);
			return rgba((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, 255);
		}
		const n = parseInt(digits, 16);
		return argbToRgba(n >>> 0);
	}
	const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(
		value.trim(),
	);
	if (rgb) {
		const a = rgb[4] === undefined ? 255 : Math.round(parseFloat(rgb[4]) * 255);
		return rgba(
			Math.min(255, Math.max(0, parseInt(rgb[1], 10))),
			Math.min(255, Math.max(0, parseInt(rgb[2], 10))),
			Math.min(255, Math.max(0, parseInt(rgb[3], 10))),
			Math.min(255, Math.max(0, a)),
		);
	}
	return undefined;
}

function num(value: any, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// ------------------------------------------------------------------- SVG output

export interface SvgOptions {
	/** Resolver turning image bytes into an `href` value. */
	imageHref?: (img: PrimImage) => string;
	/** Optional converter (e.g. PDF page -> PNG) before embedding into SVG. */
	imageOverride?: (img: PrimImage) => { mime: string; data: Buffer } | null;
	/** Font family for regular text. */
	fontFamily?: string;
}

export function primitivesToSvg(
	render: PageRender,
	options: SvgOptions = {},
): string {
	const fontFamily = options.fontFamily ?? 'Helvetica, Arial, sans-serif';
	const imageHref =
		options.imageHref ??
		((img: PrimImage) => `data:${img.mime};base64,${img.data.toString('base64')}`);

	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${render.width}" height="${render.height}" viewBox="0 0 ${render.width} ${render.height}">`,
	);
	parts.push(`<rect x="0" y="0" width="${render.width}" height="${render.height}" fill="${cssColor(rgba(255, 255, 255))}"/>`);

	for (const prim of render.primitives) {
		switch (prim.kind) {
			case 'rect': {
				parts.push(
					`<rect x="${round(prim.x)}" y="${round(prim.y)}" width="${round(prim.w)}" height="${round(prim.h)}" fill="${cssColor(prim.fill)}"${opacityAttr(colorOpacity(prim.fill))}/>`,
				);
				break;
			}
			case 'line': {
				parts.push(
					`<line x1="${round(prim.x1)}" y1="${round(prim.y1)}" x2="${round(prim.x2)}" y2="${round(prim.y2)}" stroke="${cssColor(prim.stroke)}" stroke-width="${round(prim.strokeWidth)}" stroke-linecap="round"${opacityAttr(colorOpacity(prim.stroke))}/>`,
				);
				break;
			}
			case 'path': {
				const attrs: string[] = [`d="${prim.d}"`];
				if (prim.fill) {
					attrs.push(`fill="${cssColor(prim.fill)}"`);
					const op = prim.fillOpacity ?? colorOpacity(prim.fill);
					if (op < 1) attrs.push(`fill-opacity="${op}"`);
				} else {
					attrs.push('fill="none"');
				}
				if (prim.stroke) {
					attrs.push(
						`stroke="${cssColor(prim.stroke)}"`,
						`stroke-width="${round(prim.strokeWidth ?? 1)}"`,
						'stroke-linecap="round"',
						'stroke-linejoin="round"',
					);
					const op = colorOpacity(prim.stroke);
					if (op < 1) attrs.push(`stroke-opacity="${op}"`);
				}
				if (prim.blendMode) attrs.push(`style="mix-blend-mode:${prim.blendMode}"`);
				parts.push(`<path ${attrs.join(' ')}/>`);
				break;
			}
			case 'image': {
				const override = options.imageOverride?.(prim) ?? null;
				const effectivePrim: PrimImage = override
					? { ...prim, mime: override.mime, data: override.data }
					: prim;
				if (effectivePrim.mime === 'application/pdf') {
					parts.push(
						`<rect x="${round(prim.x)}" y="${round(prim.y)}" width="${round(prim.w)}" height="${round(prim.h)}" fill="#ffffff" stroke="#d0d7de" stroke-width="1"/>`,
					);
					break;
				}
				const href = imageHref(effectivePrim);
				const clipId = `clip${parts.length}`;
				const needClip = Boolean(prim.clip);
				const needXform =
					prim.rotation !== 0 || prim.flipX || prim.flipY;
				let open = '<g';
				if (needClip) open += ` clip-path="url(#${clipId})"`;
				if (needXform) {
					const cx = prim.x + prim.w / 2;
					const cy = prim.y + prim.h / 2;
					let tf = `translate(${round(cx)} ${round(cy)})`;
					if (prim.rotation) tf += ` rotate(${round((prim.rotation * 180) / Math.PI)})`;
					if (prim.flipX || prim.flipY) {
						tf += ` scale(${prim.flipX ? -1 : 1} ${prim.flipY ? -1 : 1})`;
					}
					tf += ` translate(${round(-cx)} ${round(-cy)})`;
					open += ` transform="${tf}"`;
				}
				open += '>';
				parts.push(open);

				if (needClip) {
					const sx = prim.naturalW > 0 ? prim.w / prim.naturalW : 1;
					const sy = prim.naturalH > 0 ? prim.h / prim.naturalH : 1;
					const c = prim.clip!;
					const vx = c.x * sx;
					const vy = c.y * sy;
					const vw = c.w * sx;
					const vh = c.h * sy;
					parts.push(
						`<defs><clipPath id="${clipId}"><rect x="${round(prim.x + vx)}" y="${round(prim.y + vy)}" width="${round(vw)}" height="${round(vh)}"/></clipPath></defs>`,
					);
				}
				parts.push(
					`<image href="${href}" x="${round(prim.x)}" y="${round(prim.y)}" width="${round(prim.w)}" height="${round(prim.h)}" preserveAspectRatio="none"/>`,
				);
				parts.push('</g>');
				break;
			}
			case 'text': {
				const attrs: string[] = [
					`x="${round(prim.x)}"`,
					`y="${round(prim.y)}"`,
					`font-size="${round(prim.size)}"`,
					`fill="${cssColor(prim.color)}"`,
				];
				const family = prim.mono
					? 'Courier, monospace'
					: `${fontFamily}`;
				attrs.push(`font-family="${family}"`);
				if (prim.bold) attrs.push('font-weight="bold"');
				if (prim.italic) attrs.push('font-style="italic"');
				if (prim.anchor && prim.anchor !== 'start') attrs.push(`text-anchor="${prim.anchor}"`);
				if (colorOpacity(prim.color) < 1) {
					attrs.push(`fill-opacity="${colorOpacity(prim.color)}"`);
				}
				const open = prim.underline || prim.strike ? '<g>' : '';
				if (open) parts.push(open);
				parts.push(`<text ${attrs.join(' ')}>${escapeXml(prim.text)}</text>`);
				if (prim.underline || prim.strike) {
					const w = estimateTextWidth(prim.text, prim.size);
					let x = prim.x;
					if (prim.anchor === 'middle') x -= w / 2;
					else if (prim.anchor === 'end') x -= w;
					if (prim.underline) {
						parts.push(
							`<line x1="${round(x)}" y1="${round(prim.y + prim.size * 0.12)}" x2="${round(x + w)}" y2="${round(prim.y + prim.size * 0.12)}" stroke="${cssColor(prim.color)}" stroke-width="${Math.max(1, prim.size * 0.06)}"/>`,
						);
					}
					if (prim.strike) {
						parts.push(
							`<line x1="${round(x)}" y1="${round(prim.y - prim.size * 0.3)}" x2="${round(x + w)}" y2="${round(prim.y - prim.size * 0.3)}" stroke="${cssColor(prim.color)}" stroke-width="${Math.max(1, prim.size * 0.06)}"/>`,
						);
					}
					parts.push('</g>');
				}
				break;
			}
		}
	}

	parts.push('</svg>');
	return parts.join('');
}

function opacityAttr(op: number): string {
	return op < 1 ? ` fill-opacity="${op}"` : '';
}

function round(v: number): number {
	const r = Math.round(v * 100) / 100;
	return Object.is(r, -0) ? 0 : r;
}

function escapeXml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}
