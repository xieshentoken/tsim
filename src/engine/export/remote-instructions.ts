/** User-facing instructions shipped with a standalone remote engineering job. */
export function remoteInstructions(cad: boolean, coupled: boolean): string {
	return `# Remote OpenFOAM mesh and solve package

This package contains a saved simulation specification${cad ? ", its project STEP copy" : ""}, the tested case generator and run scripts.
Exporting it did not inspect CAD, generate a mesh, start a solver or benchmark the source computer.
The target computer performs those steps only when you invoke Allmesh or Allrun.
${coupled ? "\nIMPORTANT: this is the OpenFOAM thermal stage only. The original mechanics settings remain in spec.json, but this package does not map temperatures to CalculiX or compute warpage/stress.\n" : ""}
## Target software

- Linux, ESI/OpenCFD OpenFOAM v2512, with its normal shell environment loaded.
- Node.js 22.19 or newer. The JavaScript runner is bundled: do not run npm install.
${cad ? "- Python 3.12 with the Gmsh Python API (OpenCASCADE enabled). All Python helper modules used by the worker are included.\n- A Python virtual environment is recommended: python3 -m venv .venv; .venv/bin/python -m pip install -r requirements.txt\n- On Ubuntu the Gmsh wheel also needs system libraries such as libglu1-mesa (install them using your system package manager).\n- Set GMSH_PYTHON to the absolute path of that virtual environment's Python. Python -I ignores user-site packages, so installing only with pip --user will not work.\n" : ""}- MPI and a working mpirun are required only for an explicit --cores value above 1.

The archive does not include OpenFOAM, Node, Python, MPI, CAD applications or a cluster scheduler.
The scripts reject other OpenFOAM versions. Install the matching release rather than silently converting dictionaries.
Place the unpacked directory on a path without spaces or quotes (for example /work/thermal-job).
No hardware feasibility guarantee is implied: ensure the target has sufficient RAM, disk and allowed CPU allocation.

## Prepare on the target

Load your OpenFOAM environment, for example:

    . /path/to/OpenFOAM-v2512/etc/bashrc
${cad ? "    export GMSH_PYTHON=\"$PWD/.venv/bin/python\"\n" : ""}
Use an absolute THERMAL_OPENFOAM_ENV or THERMAL_GMSH_ENV only if your installation needs an additional environment script.
These are target-machine settings; no source-machine runtime paths are embedded in the package.

## Generate and check the mesh

    bash Allmesh

This generates a new case under cases/, converts or constructs its mesh, splits named regions,
copies initial fields and runs checkMesh. A failed geometry or mesh check stops the job.
There is no automatic geometry repair, physics reduction or mesh coarsening.
The mesh uses the saved specification. CAD quality and the chosen mesh may still fail on the target;
an export integrity check is not a CAD, mesh-quality or numerical-accuracy acceptance.

## Solve

    bash Allrun

Allrun prepares the mesh if it has not been prepared, then runs the OpenFOAM thermal solver.
Default execution is serial. Explicit parallel example:

    bash Allmesh --cores 4
    bash Allrun --cores 4

The selected core count must fit the target's MPI/CPU allocation. It is not calibrated automatically.
No performance benchmark, local-model query or network request is used by this runner.
Logs, verification.json and metrics.json are written beside the generated case's .thermal/ records.
Read verification.json before relying on numbers. A completed solver is not proof that the result passed verification.

## Repeating or changing the job

- Existing generated cases are kept by default. Allmesh refuses to overwrite a previous case.
- To deliberately regenerate it, use bash Allmesh --rebuild [--cores N]. This deletes only this package's generated case and its old outputs.
- Allrun refuses to overwrite a previous run. Use --rerun to deliberately restart from the initial conditions.
- This mode starts a new calculation; it does not continue a source-machine time folder.
- Editing spec.json or the packaged STEP invalidates an existing generated mesh. Regenerate explicitly after reviewing changes.
- Do not edit the files while generation or solving is in progress. A per-package lock prevents concurrent script invocations.
- Ctrl+C requests cancellation. CAD workers are cancelled; an active solver is asked to stop and write its current state.

The package is independent of the ThermalSim GUI and contains no API credentials, chat transcripts or application settings.
Target runtime tools retain their own licensing requirements. Generated Python worker code retains its source comments.
`;
}
