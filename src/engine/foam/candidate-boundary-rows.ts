import { meshCoordinateMm, meshLabel } from "./historical-mesh-ascii.ts";

export function candidatePolygonRows(accept: (face: number, labels: number[], count: number) => void) {
	let face = 0, count = 0, field = 0;
	const labels: number[] = [];
	return { token(token: string): boolean {
		if (field === 0) {
			count = meshLabel(token);
			if (count < 3 || count > 32) throw new Error("Candidate preview supports native polygons with 3–32 vertices.");
		} else if (field === 1) {
			if (token !== "(") throw new Error("Invalid candidate face opening.");
		} else if (field === count + 2) {
			if (token !== ")") throw new Error("Invalid candidate face closing.");
			accept(face++, labels, count);
			field = 0;
			return true;
		} else labels[field - 2] = meshLabel(token);
		field++;
		return false;
	} };
}

export function candidatePointRows(accept: (point: number, xyz: number[]) => void, coordinate: (token: string) => number = meshCoordinateMm) {
	let point = 0, field = 0;
	const xyz = [0,0,0];
	return { token(token: string): boolean {
		if (field === 0) {
			if (token !== "(") throw new Error("Invalid candidate point opening.");
		} else if (field === 4) {
			if (token !== ")") throw new Error("Invalid candidate point closing.");
			accept(point++, xyz);
			field = 0;
			return true;
		} else xyz[field - 1] = coordinate(token);
		field++;
		return false;
	} };
}
