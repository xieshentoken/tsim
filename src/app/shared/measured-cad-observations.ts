/**
 * Measured example observations for one specific customer part are not
 * distributed with this repository, and are never an acceptance result for a
 * new partition. Arbitrary STEP hashes get no preset.
 */
export const measuredObservationReceipt = {
	file: "",
	sha256: "",
	method: "occt-native-IN-ON-OUT",
	classificationToleranceMm: 1e-8,
};

export interface MeasuredCadObservation {
	label: string;
	pointMm: [number, number, number];
	sourceMaterials: string[];
	partitionMaterials: string[];
	expectedMaterial: string;
	passed: boolean;
}

export const measuredCadObservations: MeasuredCadObservation[] = [];
