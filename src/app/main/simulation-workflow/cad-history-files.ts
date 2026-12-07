import { lstatSync, realpathSync } from "node:fs";

export type HistoryFileCache<T = unknown> = Map<string, { stamp: string; value: T | undefined }>;

/** Only reparse a regular, local receipt when its on-disk identity changes. */
export function readHistoryFile<T>(file: string, maxBytes: number, cache: HistoryFileCache<T> | undefined,
	read: (savedAt: string) => T | undefined): T | undefined {
	try {
		const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
		if (!stat || !stat.isFile() || stat.nlink !== 1n || stat.size > maxBytes || realpathSync(file) !== file) return;
		const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
		const previous = cache?.get(file);
		if (previous?.stamp === stamp) return previous.value;
		let value: T | undefined;
		try { value = read(new Date(Number(stat.mtimeMs)).toISOString()); }
		catch (error) { console.warn("Could not read processing history receipt", file, error instanceof Error ? error.message : "Unreadable receipt"); }
		if (cache) {
			if (cache.size >= 128 && !cache.has(file)) cache.delete(cache.keys().next().value!);
			cache.set(file, { stamp, value });
		}
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not access processing history receipt", file, error);
		return;
	}
}
