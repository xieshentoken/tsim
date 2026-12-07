import { inflateRawSync } from "node:zlib";

const MAX_PARTS = 1_000;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;

/** Validate Office ZIP members and their actual expansion before a library loads the archive. */
export function inspectOfficeZip(data: Buffer, extension: string): void {
	if (data.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
		throw new Error("Encrypted or mismatched Office files cannot be read. Save an unencrypted copy in the correct format.");
	}
	let end = -1;
	for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset--) {
		if (data.readUInt32LE(offset) === 0x06054b50 && offset + 22 + data.readUInt16LE(offset + 20) === data.length) { end = offset; break; }
	}
	if (end < 0) throw new Error("This is not a valid, complete Office ZIP document.");
	const count = data.readUInt16LE(end + 10);
	const directorySize = data.readUInt32LE(end + 12);
	const directoryOffset = data.readUInt32LE(end + 16);
	if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw new Error("ZIP64 Office documents are too large for attachment parsing.");
	if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || data.readUInt16LE(end + 8) !== count) throw new Error("Multi-volume Office archives are not supported.");
	if (!count || count > MAX_PARTS) throw new Error(`The Office document must contain at most ${MAX_PARTS} ZIP parts.`);
	if (directoryOffset + directorySize !== end) throw new Error("The Office ZIP directory is malformed.");
	const names = new Set<string>();
	let offset = directoryOffset, expanded = 0;
	for (let index = 0; index < count; index++) {
		if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new Error("The Office ZIP directory is malformed.");
		const flags = data.readUInt16LE(offset + 8), method = data.readUInt16LE(offset + 10);
		const compressedSize = data.readUInt32LE(offset + 20), expandedSize = data.readUInt32LE(offset + 24);
		const nameLength = data.readUInt16LE(offset + 28), extraLength = data.readUInt16LE(offset + 30), commentLength = data.readUInt16LE(offset + 32);
		const localOffset = data.readUInt32LE(offset + 42);
		const next = offset + 46 + nameLength + extraLength + commentLength;
		if (next > end) throw new Error("The Office ZIP directory is malformed.");
		if (flags & 0x41) throw new Error("Encrypted Office ZIP entries cannot be read. Save an unencrypted copy.");
		if (method !== 0 && method !== 8) throw new Error("The Office document uses an unsupported ZIP compression method.");
		if (expandedSize > MAX_PART_BYTES || (expanded += expandedSize) > MAX_EXPANDED_BYTES) throw new Error("The Office document exceeds the ZIP expansion limit (8 MiB per part, 64 MiB total). Split or simplify it.");
		const nameBytes = data.subarray(offset + 46, offset + 46 + nameLength), name = nameBytes.toString("utf8");
		if (!name || name.includes("\\") || name.includes("\0") || name.startsWith("/") || /^[a-z]:/i.test(name) || name.split("/").includes("..") || names.has(name)) throw new Error("The Office ZIP contains invalid or duplicate part names.");
		if (((data.readUInt32LE(offset + 38) >>> 16) & 0xf000) === 0xa000) throw new Error("Symbolic links are not permitted in Office attachments.");
		names.add(name);
		if (localOffset + 30 > directoryOffset || data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("The Office ZIP member header is malformed.");
		const localFlags = data.readUInt16LE(localOffset + 6), localNameLength = data.readUInt16LE(localOffset + 26), localExtraLength = data.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + localNameLength + localExtraLength;
		if (localFlags & 0x41) throw new Error("Encrypted Office ZIP entries cannot be read. Save an unencrypted copy.");
		if (data.readUInt16LE(localOffset + 8) !== method || !data.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes) || dataStart + compressedSize > directoryOffset) throw new Error("The Office ZIP member does not match its directory entry.");
		// A dishonest size field must not bypass the expansion budget.
		try {
			const size = method === 0 ? compressedSize : inflateRawSync(data.subarray(dataStart, dataStart + compressedSize), { maxOutputLength: Math.max(1, expandedSize) }).length;
			if (size !== expandedSize) throw new Error("Incorrect expanded size.");
		} catch {
			throw new Error("The Office ZIP member has invalid compressed data or an incorrect expanded size.");
		}
		offset = next;
	}
	const documentPart = extension === ".docx" ? "word/document.xml" : extension === ".xlsb" ? "xl/workbook.bin" : "xl/workbook.xml";
	if (offset !== end || !names.has("[Content_Types].xml") || !names.has(documentPart)) throw new Error(`The file does not contain a valid ${extension} document.`);
}
