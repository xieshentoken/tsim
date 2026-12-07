import { PACKAGE_LIMITS, packagePath, registerPackagePath } from "./package-types.ts";

export interface ZipMember { name: string; directory: boolean; bytes: number; crc: number }

/** Check the raw directory before JSZip normalizes names or coalesces duplicates. */
export function inspectPackageZip(data: Buffer): ZipMember[] {
	let end = -1;
	for (let p = data.length - 22; p >= Math.max(0, data.length - 65_557); p--) {
		if (data.readUInt32LE(p) === 0x06054b50 && p + 22 + data.readUInt16LE(p + 20) === data.length) { end = p; break; }
	}
	if (end < 0) throw new Error("This is not a complete ZIP archive. Only unencrypted ZIP packages are supported.");
	const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), start = data.readUInt32LE(end + 16);
	if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw new Error("ZIP64 archives are not supported. Use a standard ZIP within the package limits.");
	if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || data.readUInt16LE(end + 8) !== count || start + size !== end) throw new Error("Split or malformed ZIP archives are not supported.");
	if (!count || count > PACKAGE_LIMITS.files) throw new Error(`A package must have 1–${PACKAGE_LIMITS.files} entries.`);
	const names = new Set<string>(), files: ZipMember[] = [], ranges: [number, number][] = [];
	const spellings = new Map<string, string>();
	let offset = start, total = 0;
	for (let i = 0; i < count; i++) {
		if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid ZIP directory.");
		const flags = data.readUInt16LE(offset + 8), method = data.readUInt16LE(offset + 10);
		const crc = data.readUInt32LE(offset + 16), compressed = data.readUInt32LE(offset + 20), bytes = data.readUInt32LE(offset + 24);
		const nameLength = data.readUInt16LE(offset + 28), extra = data.readUInt16LE(offset + 30), comment = data.readUInt16LE(offset + 32), local = data.readUInt32LE(offset + 42);
		const next = offset + 46 + nameLength + extra + comment;
		if (next > end || flags & 0x41 || data.readUInt16LE(offset + 34)) throw new Error("Encrypted, split or malformed ZIP entries are not supported.");
		if (![0, 8].includes(method)) throw new Error("Only stored and deflated ZIP entries are supported.");
		const type = (data.readUInt32LE(offset + 38) >>> 16) & 0xf000;
		if (type && type !== 0x8000 && type !== 0x4000) throw new Error("Package links and special files are not permitted.");
		const raw = data.subarray(offset + 46, offset + 46 + nameLength);
		let name: string;
		try { name = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { throw new Error("ZIP file names must use UTF-8."); }
		const directory = name.endsWith("/"), safe = packagePath(name), key = safe.normalize("NFC").toLowerCase();
		registerPackagePath(safe, spellings);
		if (names.has(key)) throw new Error("The ZIP contains duplicate or case-colliding file paths.");
		names.add(key);
		if (bytes > PACKAGE_LIMITS.fileBytes || (total += bytes) > PACKAGE_LIMITS.expandedBytes || (directory && bytes)) throw new Error("Package expansion exceeds 512 MiB per file or 1 GiB total.");
		if (local + 30 > start || data.readUInt32LE(local) !== 0x04034b50) throw new Error("Invalid ZIP member header.");
		const localName = data.readUInt16LE(local + 26), localExtra = data.readUInt16LE(local + 28), body = local + 30 + localName + localExtra;
		if (data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method || !data.subarray(local + 30, local + 30 + localName).equals(raw) || body + compressed > start) throw new Error("ZIP member does not match its directory.");
		if (!(flags & 8) && (data.readUInt32LE(local + 14) !== crc || data.readUInt32LE(local + 18) !== compressed || data.readUInt32LE(local + 22) !== bytes)) throw new Error("ZIP member size or checksum does not match its directory.");
		ranges.push([local, body + compressed]);
		files.push({ name, directory, bytes, crc }); offset = next;
	}
	if (offset !== end) throw new Error("Invalid ZIP directory length.");
	ranges.sort((a, b) => a[0] - b[0]);
	if (ranges.some((range, i) => i > 0 && range[0] < ranges[i - 1]![1])) throw new Error("Overlapping ZIP members are not supported.");
	return files;
}
