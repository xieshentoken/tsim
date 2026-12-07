import template from "../../../docs/review-grid-colab.ipynb";
import { colabSetupScript } from "./cloud-colab-notebook.ts";
import type { ReviewGridCaseBuild } from "../../engine/export/review-grid-case.ts";

export function reviewGridNotebook(zipSha256: string, bytes: number, mesh: ReviewGridCaseBuild): string {
	const book = JSON.parse(template) as { cells: Array<{id:string; source:string[]}> };
	const setup = book.cells.find(cell => cell.id === "install-openfoam");
	const identity = book.cells.find(cell => cell.id === "open-input");
	if (!setup || !identity) throw new Error("The validation notebook template is incomplete.");
	setup.source = [colabSetupScript(), "\n", ...setup.source];
	identity.source.unshift(
		"archive_sha256 = " + JSON.stringify(zipSha256) + "\n",
		"archive_bytes = " + bytes + "\n",
		"input_fingerprint = " + JSON.stringify(mesh.inputFingerprint) + "\n",
		"expected_cells = " + mesh.cells + "\n",
	);
	return JSON.stringify(book, null, 1) + "\n";
}
