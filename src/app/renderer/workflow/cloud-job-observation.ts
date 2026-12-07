import type { CloudJobStatus, CloudJobView } from "../../shared/cloud-job.ts";

const firstDelay = 2_000;
const maximumDelay = 30_000;
const cancellationDelay = 5_000;

/** One observation at a time, with shorter waits after any remote stage transition. */
export function observeCloudJob(
	read: () => Promise<CloudJobView | undefined>,
	publish: (job: CloudJobView) => boolean,
	onError: (error: unknown) => void,
	urgent: boolean,
): () => void {
	let active = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let delay = firstDelay;
	let previous: CloudJobStatus | undefined;
	const observe = async () => {
		try {
			const current = await read();
			if (!active || current && !publish(current)) return;
			if (current) {
				const ceiling = current.status === "cancelling" ? cancellationDelay : maximumDelay;
				delay = current.status === previous ? Math.min(delay * 2, ceiling) : firstDelay;
				previous = current.status;
			}
			timer = setTimeout(observe, delay);
		} catch (error) {
			if (active) onError(error);
		}
	};
	if (urgent) void observe();
	else timer = setTimeout(observe, firstDelay);
	return () => {
		active = false;
		clearTimeout(timer);
	};
}
