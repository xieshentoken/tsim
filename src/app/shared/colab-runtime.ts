export type ColabCpuShape = "standard" | "high-ram";

export type ColabRuntimeOrigin = "borrowed" | "created" | "creation-unconfirmed";

export interface ColabRuntimeChoice {
	session: string;
	shape: ColabCpuShape;
	assignment: string;
}

export interface ColabRuntimeStatus {
	targetId: string;
	session: string;
	shape: ColabCpuShape;
	origin: ColabRuntimeOrigin;
	cores: number;
	memoryGiB: number;
	diskFreeBytes: number;
	openFoamReady: boolean;
	observedAt: string;
}

export type ColabCreationRequest = Pick<ColabRuntimeChoice, "session" | "shape">;

export interface ColabRuntimeInventory {
	sessions: ColabRuntimeChoice[];
	pendingCreations: ColabCreationRequest[];
}

export const colabCpuLabel = (shape: ColabCpuShape) => shape === "high-ram" ? "High-RAM CPU" : "Standard CPU";
