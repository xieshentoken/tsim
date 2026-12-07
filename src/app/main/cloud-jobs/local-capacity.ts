import { statfsSync } from "node:fs";
import { freemem } from "node:os";
import type { LocalCloudCapacity } from "../../shared/cloud-capacity.ts";

export function readLocalCapacity(directory: string): LocalCloudCapacity {
	const capacity: LocalCloudCapacity = { observedAt: new Date().toISOString() };
	const available = freemem();
	if (Number.isSafeInteger(available) && available >= 0) capacity.availableRamBytes = available;
	try {
		const volume = statfsSync(directory, { bigint: true });
		const free = Number(volume.bavail * volume.bsize);
		if (Number.isSafeInteger(free) && free >= 0) capacity.freeDiskBytes = free;
	} catch {
		// A detached or inaccessible project volume has no current capacity observation.
	}
	return capacity;
}
