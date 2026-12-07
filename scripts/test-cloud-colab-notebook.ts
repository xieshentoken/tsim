/** Verify the installed bundle carries the exact template without a runtime docs directory. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import type { ColabCli } from "../src/app/main/cloud-jobs/colab-cli.ts";
import { installColabOpenFoam } from "../src/app/main/cloud-jobs/colab-runtime.ts";

const scratch = await mkdtemp(join(tmpdir(), "thermal-colab-notebook-"));
const module = join(scratch, "installed-notebook.mjs");
await build({ entryPoints: ["src/app/main/cloud-colab-notebook.ts"], outfile: module,
	bundle: true, platform: "node", format: "esm", loader: { ".ipynb": "text" } });
const { saveCloudColabNotebook, saveCloudColabSetup } = await import(pathToFileURL(module).href);
const destination = join(scratch, "saved-template.ipynb");
assert.equal(await saveCloudColabNotebook(destination), destination);
const expected = await readFile("docs/cloud-solve-colab.ipynb", "utf8");
assert.equal(await readFile(destination, "utf8"), expected);
assert.ok((await stat(destination)).size > 1000);
const notebook = JSON.parse(expected);
assert.equal(notebook.nbformat, 4);
const code = notebook.cells.filter((cell: { cell_type: string }) => cell.cell_type === "code");
assert.equal(code.length, 5);
for (const cell of code) {
	assert.equal(cell.execution_count, null);
	assert.deepEqual(cell.outputs, []);
}
const setup = join(scratch, "saved-setup.py");
assert.equal(await saveCloudColabSetup(setup), setup);
const savedSetup = await readFile(setup, "utf8");
assert.equal(savedSetup, code[0].source.join(""));
assert.match(savedSetup, /openfoam2512-default/);
assert.doesNotMatch(savedSetup, /run-remote\.py|files\.upload|files\.download/);
execFileSync("python3", ["-c", "import ast,json,sys; b=json.load(open(sys.argv[1])); [ast.parse(''.join(c['source'])) for c in b['cells'] if c['cell_type']=='code']", destination]);
assert.doesNotMatch(expected, /foamVersion|drive\.mount/);
assert.match(expected, /Using:/);
assert.match(expected, /all\(v ==/);
// OpenFOAM interprets caller arguments when its bashrc is sourced.
const extractCommands = `
import ast,json,sys
commands=[]
for cell in json.load(open(sys.argv[1]))["cells"]:
    if cell["cell_type"] == "code":
        for node in ast.walk(ast.parse("".join(cell["source"]))):
            if isinstance(node, ast.List) and [getattr(x,"value",None) for x in node.elts[:2]] == ["bash","-c"]:
                commands.append(ast.literal_eval(node.elts[2]))
print(json.dumps(commands))
`;
const shells: string[] = JSON.parse(execFileSync("python3", ["-c", extractCommands, destination], { encoding: "utf8" }));
assert.equal(shells.length, 2);
const rc = join(scratch, "OpenFOAM test.bashrc"), job = join(scratch, "Case with spaces");
await writeFile(rc, 'test "$#" -eq 0 || return 73\nexport WM_PROJECT_VERSION=v2512\ncheckMesh() { test "$1" = -help && echo OpenFOAM-2512; }\n');
assert.equal(execFileSync("bash", ["-c", shells[0]!, "thermal-cloud", rc, "checkMesh"], { encoding: "utf8" }).trim(), "OpenFOAM-2512");
await mkdir(job);
await writeFile(join(job, "run-remote.py"), 'import os,sys\nassert os.environ["WM_PROJECT_VERSION"] == "v2512" and sys.argv[1:] == ["--cores", "1"]\n');
execFileSync("bash", ["-c", shells[1]!, "thermal-cloud", rc, job, "1"]);

// Run the actual Python sent by the desktop. Replace only the remote dependencies.
const boot = "a".repeat(64);
const installFixture = (command: string, response: string, exitCode: number): Pick<ColabCli, "execute"> => ({
	execute: async (source: string) => {
		const fixtures = String.raw`
import sys
import platform
boot_identity = lambda: ${JSON.stringify(boot)}
openfoam_ready = lambda: False
os.geteuid = lambda: 0
platform.system = lambda: 'Linux'
real_run = subprocess.run
def fake_setup_command(argv, **kwargs):
    if ' '.join(argv[:2]) == ${JSON.stringify(command)}:
        return real_run([sys.executable, '-c', ${JSON.stringify(
			`import sys; print(${JSON.stringify(response)}, file=sys.stderr); sys.exit(${exitCode})`,
		)}], **kwargs)
    return real_run([sys.executable, '-c', 'pass'], **kwargs)
subprocess.run = fake_setup_command
`;
		const request = source.replace("\nif boot_identity() !=", fixtures + "\nif boot_identity() !=");
		return execFileSync("python3", ["-c", request], { encoding: "utf8" });
	},
});
const isolatedSetup = savedSetup.replace("/usr/lib/openfoam/openfoam2512/etc/bashrc", join(scratch, "uninstalled.bashrc"));
for (const [cmd, output, code, expected] of [
	["apt-get install", "E: Unable to locate package openfoam2512-default", 100, /installing openfoam2512-default with APT \(exit code 100\).*could not find/],
	["apt-get install", "E: dpkg was interrupted", 100, /installing openfoam2512-default.*interrupted dpkg/],
	["apt-get install", "E: subprocess failed without further information", 100, /installing openfoam2512-default with APT \(exit code 100\)/],
	["apt-get install", "E: No space left on device", 100, /installing openfoam2512-default.*insufficient free disk/],
	["apt-get update", "E: Failed to fetch https://example.org/synthetic-secret 503 Service Unavailable", 100, /refreshing the APT package lists.*repository rejected/],
	["curl -fSL", "curl: (6) Could not resolve host: example.org", 6, /downloading the OpenCFD.*could not reach/],
] as const) {
	await assert.rejects(installColabOpenFoam(installFixture(cmd, output, code), new AbortController().signal, boot, isolatedSetup), (error: Error) => {
		const log = error.message.match(/\/tmp\/thermal-openfoam-setup-[a-z0-9_]{8}\.log/)?.[0];
		assert(log);
		try { assert.equal(readFileSync(log, "utf8").trim(), output); }
		finally { unlinkSync(log); }
		assert.match(error.message, expected);
		assert.doesNotMatch(error.message, /example.org|synthetic-secret|Traceback/);
		return true;
	});
}
console.log("ok bundled notebook saves the exact single-source template with 5 valid, unexecuted Python cells; no runtime docs or foamVersion dependency");
console.log("ok real installer subprocess failures return a setup phase and safe reason without provider output");

const reviewModule = join(scratch, "installed-review-notebook.mjs");
await build({ entryPoints: ["src/app/main/review-grid-colab-notebook.ts"], outfile: reviewModule,
	bundle: true, platform: "node", format: "esm", loader: { ".ipynb": "text" } });
const { reviewGridNotebook } = await import(pathToFileURL(reviewModule).href);
const reviewBook = join(scratch, "review.ipynb");
await writeFile(reviewBook, reviewGridNotebook("a".repeat(64), 123456789,
	{ inputFingerprint: "c".repeat(64), cells: 100 }));
const review = JSON.parse(await readFile(reviewBook, "utf8"));
assert.ok(review.cells.find((cell: {id: string}) => cell.id === "install-openfoam").source.join("").startsWith(savedSetup));
const inputs = join(scratch, "Review grid inputs");
await mkdir(inputs);
execFileSync("python3", ["scripts/test-review-grid-colab-input.py", reviewBook, inputs]);
console.log("ok review-grid notebook verifies its matching archive and each input; corrupt, unrelated and unsafe inputs are rejected");
