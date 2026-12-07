import { z } from "zod";
import { mpiCapacitySchema } from "../simulation-workflow/cloud-mpi.ts";
import type { ColabCpuShape, ColabRuntimeChoice } from "../../shared/colab-runtime.ts";
import { ColabCli } from "./colab-cli.ts";
import { remoteRuntime } from "./remote-runtime.ts";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const colabRuntimeProbe = z.object({
	boot: sha,
	cores: z.number().int().positive().max(65_536),
	memoryGiB: z.number().min(0.1).max(1024),
	diskFreeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	openFoamReady: z.boolean(),
});
const responsePrefix = "THERMAL_COLAB_RUNTIME_V1 ";
const mpiCapacityPrefix = "THERMAL_COLAB_MPI_CAPACITY_V1 ";
const installPrefix = "THERMAL_COLAB_INSTALL_V1 ";
const installSteps = {
	environment: "checking the runtime environment",
	"download-repository": "downloading the OpenCFD repository setup script",
	"configure-repository": "configuring the OpenCFD APT repository",
	"refresh-packages": "refreshing the APT package lists",
	"install-package": "installing openfoam2512-default with APT",
	"verify-version": "verifying the OpenCFD v2512 executables",
} as const;
const installReasons = {
	"requires-linux": "Use a Linux Colab runtime.",
	permission: "The runtime denied the setup operation. Check root and package-manager permissions.",
	"disk-full": "The runtime has insufficient free disk space for installation.",
	"package-lock": "Another package operation holds the APT lock. Wait for it to finish before retrying.",
	"package-unavailable": "APT could not find installable OpenCFD v2512 packages. Check repository and Ubuntu release support.",
	"dependency-conflict": "APT reported unmet or held dependencies for the v2512 packages.",
	"package-manager-interrupted": "APT reported an interrupted dpkg operation. Check the package manager in this runtime before retrying.",
	"repository-network": "The runtime could not reach the package repository. Check its network connection, then retry.",
	"repository-response": "The package repository rejected the request or could not be verified. Check the official OpenCFD repository.",
	"command-missing": "A required setup command is missing from this runtime.",
	"command-failed": "Check the package manager or OpenCFD setup on this named runtime before retrying.",
	"missing-installation": "The expected OpenCFD v2512 installation files are missing.",
	"wrong-version": "The installed tools did not identify themselves as OpenCFD OpenFOAM v2512.",
} as const;
const installFailure = z.strictObject({
	step: z.enum(Object.keys(installSteps) as (keyof typeof installSteps)[]),
	reason: z.enum(Object.keys(installReasons) as (keyof typeof installReasons)[]),
	exitCode: z.number().int().min(1).max(255).optional(),
	logFile: z.string().regex(/^\/tmp\/thermal-openfoam-setup-[a-z0-9_]{8}\.log$/).optional(),
});

const runtimeSource = remoteRuntime + String.raw`
import json

class Refused(Exception):
    pass

def openfoam_ready():
    try:
        foundation()
        return True
    except (Refused, OSError, subprocess.SubprocessError):
        return False
`;

function runtimeJson(output: string, prefix: string): unknown {
	const lines = output.split(/\r?\n/).filter(line => line.startsWith(prefix));
	if (lines.length !== 1) return undefined;
	try { return JSON.parse(lines[0].slice(prefix.length)); }
	catch { return undefined; }
}

/** Read capacity on the named existing instance without installing a supervisor or staging a Case. */
export async function inspectColabMpiCapacity(cli: ColabCli, signal: AbortSignal, shape: ColabCpuShape) {
	const runtime = await cli.cpuRuntime(signal, shape);
	const output = await cli.execute(runtimeSource + `
if openfoam_ready():
    print('${mpiCapacityPrefix}' + json.dumps(mpi_capacity(), allow_nan=False))
`, signal, 35_000);
	const result = mpiCapacitySchema.safeParse(runtimeJson(output, mpiCapacityPrefix));
	if (!result.success) throw new Error("The Colab runtime did not provide MPI CPU, available memory and disk capacity. Check that OpenFOAM v2512 is ready.");
	if ((await cli.cpuRuntime(signal, shape)).assignment !== runtime.assignment)
		throw new Error("The named Colab instance changed during MPI capacity inspection. Select the current runtime and retry.");
	return result.data;
}

export async function inspectColabRuntime(cli: ColabCli, signal: AbortSignal, expected?: ColabRuntimeChoice) {
	const runtime = await cli.cpuRuntime(signal);
	if (expected && (runtime.assignment !== expected.assignment || runtime.shape !== expected.shape)) {
		throw new Error("The selected Colab assignment changed. Refresh the session list before connecting.");
	}
	const output = await cli.execute(runtimeSource + String.raw`
print('THERMAL_COLAB_RUNTIME_V1 ' + json.dumps({
    'boot': boot_identity(), 'cores': cpu_count(), 'memoryGiB': memory_gib()[0],
    'diskFreeBytes': shutil.disk_usage(CONTENT).free, 'openFoamReady': openfoam_ready(),
}))
`, signal, 35_000);
	const probe = colabRuntimeProbe.safeParse(runtimeJson(output, responsePrefix));
	if (!probe.success) throw new Error("The Colab runtime did not return valid capacity and OpenFOAM readiness.");
	if ((await cli.cpuRuntime(signal)).assignment !== runtime.assignment) {
		throw new Error("The named Colab assignment changed during inspection. Select it again before continuing.");
	}
	return { runtime, probe: probe.data };
}

/** Compare the boot identity again in the same kernel request before starting installation. */
export async function installColabOpenFoam(cli: Pick<ColabCli, "execute">, signal: AbortSignal, boot: string, script: string): Promise<void> {
	const expectedBoot = sha.parse(boot);
	const output = await cli.execute(runtimeSource + `
if boot_identity() != ${JSON.stringify(expectedBoot)}:
    print('THERMAL_COLAB_INSTALL_V1 changed')
else:
    installer = {'__name__': 'thermal_openfoam_setup'}
    try:
        if not openfoam_ready():
            exec(compile(${JSON.stringify(script)}, '<thermal-openfoam-v2512-setup>', 'exec'), installer)
            installer['setup_openfoam']()
    except Exception as error:
        failure = (error.failure if isinstance(error, installer.get('OpenFoamSetupError', type(None)))
                   else {'step': 'environment', 'reason': 'command-failed'})
        print('THERMAL_COLAB_INSTALL_V1 failed ' + json.dumps(failure), flush=True)
    else:
        print('THERMAL_COLAB_INSTALL_V1 checked', flush=True)
`, signal, 900_000);
	const responses = output.split(/\r?\n/).filter(line => line.startsWith(installPrefix));
	const response = responses.length === 1 ? responses[0]!.slice(installPrefix.length) : undefined;
	if (response === "checked") return;
	if (response === "changed") {
		throw new Error("The approved Colab runtime was replaced before installation.");
	}
	if (response?.startsWith("failed ")) {
		let payload: unknown;
		try { payload = JSON.parse(response.slice("failed ".length)); } catch { /* Treat malformed output as an unconfirmed response. */ }
		const failure = installFailure.safeParse(payload);
		if (failure.success) {
			const { step, reason, exitCode, logFile } = failure.data;
			const status = exitCode === undefined ? "" : ` (exit code ${exitCode})`;
			const log = logFile ? ` The diagnostic log is saved at ${logFile} in this runtime.` : "";
			throw new Error(`OpenFOAM v2512 setup failed while ${installSteps[step]}${status}. ${installReasons[reason]}${log}`);
		}
	}
	throw new Error("The Colab runtime did not confirm the OpenFOAM installation. Use Check runtime on this session before retrying.");
}
