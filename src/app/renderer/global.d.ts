import type { ThermalApi } from "../shared/api.ts";

declare global {
	interface Window {
		thermal: ThermalApi;
	}
}
