const test = require('node:test');
const assert = require('node:assert/strict');
const { BSON } = require('bson');
const { PDFDocument } = require('pdf-lib');

const { parseNote, extractLinkedReferences, allPages } = require('../dist/lib/saber/note');
const {
	renderPagePng,
	exportNoteToPdf,
	exportNoteToSba,
	parsePageSelection,
} = require('../dist/lib/saber/export');
const { unzip } = require('../dist/lib/zip');

function f32Point(x, y, p) {
	const buf = Buffer.alloc(p === undefined ? 8 : 12);
	buf.writeFloatLE(x, 0);
	buf.writeFloatLE(y, 4);
	if (p !== undefined) buf.writeFloatLE(p, 8);
	return buf;
}

// 1x1 red PNG
const TINY_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);

function buildSampleSbn2() {
	const doc = {
		v: 20,
		dt: 'note',
		ni: 3,
		b: 0xffffffff,
		p: 'lined',
		l: 40,
		lt: 2,
		c: 0,
		z: [
			{
				w: 1000,
				h: 1400,
				s: [
					{
						ty: 'fountainPen',
						c: 0xff112233,
						s: 12,
						t: 0.5,
						sm: 0.5,
						sl: 0.5,
						sp: true,
						cs: true,
						ce: true,
						p: [
							f32Point(100, 120, 0.5),
							f32Point(180, 140, 0.7),
							f32Point(260, 160, 0.6),
						],
					},
					{
						ty: 'Highlighter',
						c: 0xffffff00,
						s: 24,
						t: 0,
						sm: 0.5,
						sl: 0.5,
						sp: false,
						cs: true,
						ce: true,
						p: [f32Point(90, 200), f32Point(300, 200)],
					},
					{
						shape: 'circle',
						cx: 500,
						cy: 400,
						r: 60,
						c: 0xffcc0000,
						s: 4,
					},
				],
				i: [
					{
						id: 1,
						e: '.png',
						i: 0,
						x: 100,
						y: 500,
						w: 120,
						h: 120,
						nw: 1,
						nh: 1,
						a: 0,
					},
					{
						id: 2,
						e: '.link',
						i: 0,
						x: 100,
						y: 700,
						w: 360,
						h: 96,
						l: '/School/Linked/protokoll',
						n: 'protokoll.pdf',
					},
				],
				q: [
					{ insert: 'Meeting Notes', attributes: { bold: true } },
					{ insert: '\n', attributes: { header: 1 } },
					{ insert: 'Checked item' },
					{ insert: '\n', attributes: { list: 'checked' } },
				],
			},
			{
				w: 1000,
				h: 1400,
				s: [
					{
						ty: 'fountainPen',
						c: 0xff0000ff,
						s: 10,
						p: [f32Point(120, 120), f32Point(220, 220)],
					},
				],
				i: [],
				q: [],
			},
		],
	};
	return Buffer.from(BSON.serialize(doc));
}

test('parsePageSelection parses ranges and rejects out-of-range inputs', () => {
	assert.deepEqual(parsePageSelection('', 4), [0, 1, 2, 3]);
	assert.deepEqual(parsePageSelection('1, 3-4, 3', 5), [0, 2, 3]);
	assert.throws(() => parsePageSelection('0', 3));
	assert.throws(() => parsePageSelection('4', 3));
	assert.throws(() => parsePageSelection('3-1', 5));
});

test('Render PNG, export PDF, export SBA, and extract linked references', async () => {
	const bsonBytes = buildSampleSbn2();
	const note = parseNote(bsonBytes, '/School/Notes.sbn2');
	assert.equal(allPages(note).length, 2);

	const refs = extractLinkedReferences(note);
	assert.equal(refs.length, 1);
	assert.equal(refs[0].kind, 'noteLink');
	assert.equal(refs[0].targetPath, '/School/Linked/protokoll');
	assert.equal(refs[0].displayName, 'protokoll.pdf');

	const assets = new Map([[0, { data: TINY_PNG, mime: 'image/png' }]]);

	// PNG
	const rendered = renderPagePng(note, 0, { assets, maxPixels: 1000, showPageIndicator: true });
	assert.equal(rendered.png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
	assert.ok(rendered.png.length > 500);

	// PDF (full + subset)
	const pdfFull = await exportNoteToPdf(note, { assets, showPageIndicator: true, title: 'Notes' });
	assert.equal(pdfFull.subarray(0, 5).toString('utf8'), '%PDF-');
	const loadedFull = await PDFDocument.load(pdfFull);
	assert.equal(loadedFull.getPageCount(), 2);

	const pdfPage2 = await exportNoteToPdf(note, { assets, pageIndices: [1] });
	const loadedP2 = await PDFDocument.load(pdfPage2);
	assert.equal(loadedP2.getPageCount(), 1);

	// SBA (full + single-page subset)
	const sbaFull = exportNoteToSba(note, { assets });
	const fullZip = unzip(sbaFull);
	assert.ok(fullZip.has('main.sbn2'));
	assert.ok(fullZip.has('main.sbn2.0'));

	const sbaPage1 = exportNoteToSba(note, { assets, pageIndices: [0] });
	const p1Zip = unzip(sbaPage1);
	const reparsed = parseNote(p1Zip.get('main.sbn2'), 'main.sbn2');
	assert.equal(allPages(reparsed).length, 1);
	assert.ok(p1Zip.has('main.sbn2.0'));
});
