/**
 * Minimal, dependency-free ZIP reader/writer (PKZIP APPNOTE 6.3.x).
 *
 * Used to read and write Saber's `.sba` note archives, which the app produces
 * with the Dart `archive` package.
 */
import { deflateRawSync, inflateRawSync } from 'zlib';

export interface ZipEntry {
	name: string;
	data: Buffer;
	/** MS-DOS date/time; defaults to "now". */
	date?: Date;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;

function dosDateTime(date: Date): { time: number; date: number } {
	const d = date ?? new Date();
	const time =
		((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
	const dosDate =
		(((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
	return { time, date: dosDate };
}

function crc32(buf: Buffer): number {
	let table = crc32Table;
	if (!table) {
		table = crc32Table = new Int32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			table[n] = c;
		}
	}
	let crc = -1;
	for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
	return (crc ^ -1) >>> 0;
}
let crc32Table: Int32Array | null = null;

/** Create a ZIP archive from the given entries. */
export function zip(entries: ZipEntry[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		const crc = crc32(entry.data);
		const deflated = deflateRawSync(entry.data, { level: 6 });
		const useDeflate = deflated.length < entry.data.length;
		const stored = useDeflate ? deflated : entry.data;
		const method = useDeflate ? 8 : 0;
		const dt = dosDateTime(entry.date ?? new Date());

		const local = Buffer.alloc(30);
		local.writeUInt32LE(LOCAL_SIG, 0);
		local.writeUInt16LE(20, 4); // version needed
		local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(dt.time, 10);
		local.writeUInt16LE(dt.date, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(stored.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, nameBuf, stored);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(CENTRAL_SIG, 0);
		central.writeUInt16LE(20, 4); // version made by
		central.writeUInt16LE(20, 6); // version needed
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(dt.time, 12);
		central.writeUInt16LE(dt.date, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(stored.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30); // extra len
		central.writeUInt16LE(0, 32); // comment len
		central.writeUInt16LE(0, 34); // disk
		central.writeUInt16LE(0, 36); // internal attrs
		central.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // external attrs
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBuf);

		offset += local.length + nameBuf.length + stored.length;
	}

	const centralBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(EOCD_SIG, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...locals, centralBuf, eocd]);
}

/**
 * Extract a ZIP archive. Returns a map of entry name -> bytes.
 * Malformed archives throw.
 */
export function unzip(buf: Buffer): Map<string, Buffer> {
	const out = new Map<string, Buffer>();

	let eocdOffset = -1;
	const min = Math.min(buf.length, 22 + 0xffff);
	for (let i = buf.length - 22; i >= buf.length - min && i >= 0; i--) {
		if (buf.readUInt32LE(i) === EOCD_SIG) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset < 0) throw new Error('Not a ZIP archive: end-of-central-directory record not found');

	const entryCount = buf.readUInt16LE(eocdOffset + 10);
	let centralOffset = buf.readUInt32LE(eocdOffset + 16);

	// ZIP64 support
	if (centralOffset === 0xffffffff || entryCount === 0xffff) {
		const locatorOffset = eocdOffset - 20;
		if (locatorOffset >= 0 && buf.readUInt32LE(locatorOffset) === ZIP64_EOCD_LOCATOR_SIG) {
			const z64Offset = Number(buf.readBigUInt64LE(locatorOffset + 8));
			if (buf.readUInt32LE(z64Offset) === 0x06064b50) {
				centralOffset = Number(buf.readBigUInt64LE(z64Offset + 48));
			}
		}
	}

	let p = centralOffset;
	let count = entryCount;
	for (let i = 0; i < count; i++) {
		if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) break;
		const method = buf.readUInt16LE(p + 10);
		const compSize = buf.readUInt32LE(p + 20);
		const uncompSize = buf.readUInt32LE(p + 24);
		const nameLen = buf.readUInt16LE(p + 28);
		const extraLen = buf.readUInt16LE(p + 30);
		const commentLen = buf.readUInt16LE(p + 32);
		const localOffset = buf.readUInt32LE(p + 42);
		const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');

		p += 46 + nameLen + extraLen + commentLen;

		if (name.endsWith('/')) continue; // directory entry

		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_SIG) {
			throw new Error(`Corrupt ZIP entry: bad local header for "${name}"`);
		}
		const lNameLen = buf.readUInt16LE(localOffset + 26);
		const lExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lNameLen + lExtraLen;
		const raw = buf.subarray(dataStart, dataStart + compSize);

		let data: Buffer;
		if (method === 0) {
			data = Buffer.from(raw);
		} else if (method === 8) {
			try {
				data = inflateRawSync(raw);
			} catch (err) {
				throw new Error(`Failed to inflate ZIP entry "${name}": ${(err as Error).message}`);
			}
		} else {
			throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
		}
		if (uncompSize && data.length !== uncompSize && method === 0) {
			// tolerate, but keep what we read
		}
		out.set(name, data);
	}
	return out;
}
