export const PACKAGE_LIMITS = {
	archiveBytes: 512 * 1024 * 1024,
	fileBytes: 512 * 1024 * 1024,
	expandedBytes: 1024 * 1024 * 1024,
	files: 10_000,
	textBytes: 10 * 1024 * 1024,
	manifestBytes: 8 * 1024 * 1024,
} as const;

export interface PackageMember {
	path: string;
	bytes: number;
	sha256: string;
	kind: "document" | "text" | "geometry" | "binary";
}
export interface PackageManifest {
	version: 1;
	kind: "zip" | "folder";
	sourceBytes: number;
	sourceSha256?: string;
	expandedBytes: number;
	files: PackageMember[];
}

/** Reject aliases and traversal before creating any member path. */
export function packagePath(input: string): string {
	const path = input.endsWith("/") ? input.slice(0, -1) : input;
	if (!path || path.length > 1024 || /[\\:\u0000-\u001f\u007f]/.test(path) || path.startsWith("/") ||
		path.split("/").some(part => !part || part === "." || part === ".." || part.length > 255) || path.split("/").length > 32) {
		throw new Error("The package contains an unsafe or excessively deep file path.");
	}
	return path;
}

/** macOS may alias differently spelled parent directories as well as leaf names. */
export function registerPackagePath(path: string, names: Map<string, string>): void {
	const parts = path.split("/");
	for (let i = 1; i <= parts.length; i++) {
		const prefix = parts.slice(0, i).join("/"), key = prefix.normalize("NFC").toLowerCase();
		const previous = names.get(key);
		if (previous !== undefined && previous !== prefix) throw new Error("The package contains case-colliding or Unicode-equivalent paths.");
		names.set(key, prefix);
	}
}
