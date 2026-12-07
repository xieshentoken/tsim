// Small deterministic geometry for view state and request-order tests.
const bounds = [0, 2.1, 0, 1, 0, 1];
const regionKinds = { coldPlate: "solid", coolant: "fluid" };

function sectionReply(scope, runId, request) {
	const { identity, axis, coordinateMm, measure } = request;
	const base = { scope, runId, bounds, identity, axis, coordinateMm };
	if (measure) {
		const lengthMm = Math.hypot(...measure.fromMm.map((value, i) => measure.toMm[i] - value));
		return { ...base, measurement: {
			...measure, lengthMm, pointOnlyContacts: 0, startOnBoundary: false, endOnBoundary: false,
			regions: [{ region: "coldPlate", cellIds: [1] }, { region: "coolant", cellIds: [2, 5, 12] }],
			ambiguous: [], outside: [{ from: 0.4, to: 0.6, lengthMm: lengthMm * 0.2 }],
		} };
	}
	return { ...base, regions: Object.entries(regionKinds).map(([region, kind], index) => {
		const normal = "xyz".indexOf(axis);
		const dimensions = [0, 1, 2].filter(i => i !== normal);
		const [u, v] = dimensions;
		const offset = index * 0.5 * bounds[2 * u + 1] + .05;
		const end = offset + .4 * bounds[2 * u + 1];
		const positions = [[offset, .1], [end, .1], [end, .9], [offset, .9]].flatMap(([a, b]) => {
			const position = [0, 0, 0];
			position[normal] = coordinateMm;
			position[u] = a;
			position[v] = b;
			return position;
		});
		return { region, kind, areaMm2: (end - offset) * .8, planeOnNativePoints: false, ownership: "negative",
			positionsMm: Float32Array.from(positions), cellIds: Uint32Array.of(index + 1),
			polygonOffsets: Uint32Array.of(0, 4), polygonIndices: Uint32Array.of(0, 1, 2, 3),
			triangles: Uint32Array.of(0, 1, 2, 0, 2, 3), lines: Uint32Array.of(2, 0, 1, 2, 1, 2, 2, 2, 3, 2, 3, 0),
		};
	}) };
}

module.exports = { bounds, regionKinds, sectionReply };
