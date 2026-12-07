import { writeFile } from "node:fs/promises";
import notebook from "../../../docs/cloud-solve-colab.ipynb";

/** The build embeds the single source template, including in packaged applications. */
export async function saveCloudColabNotebook(destination: string): Promise<string> {
	await writeFile(destination, notebook, "utf8");
	return destination;
}

/** Export only the installation and version-check cell for use with colab exec. */
export function colabSetupScript(): string {
	const template = JSON.parse(notebook) as { cells: Array<{ cell_type: string; source: string | string[] }> };
	const source = template.cells.find(cell => cell.cell_type === "code")?.source;
	const script = Array.isArray(source) ? source.join("") : source;
	if (!script?.includes("openfoam2512-default") || !script.includes("WM_PROJECT_VERSION") || script.includes("run-remote.py")) {
		throw new Error("The bundled Colab v2512 installation cell is unavailable.");
	}
	return script;
}

export async function saveCloudColabSetup(destination: string): Promise<string> {
	await writeFile(destination, colabSetupScript(), "utf8");
	return destination;
}
