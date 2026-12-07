import { execFileSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";

const root=resolve(import.meta.dirname,"..");
const runtime=homeLayout(process.env.THERMAL_HOME??join(root,".thermal-home")).runtime;
const isolated=homeLayout(await mkdtemp(join(tmpdir(),"thermal-contact-facet-test-home-")));ensureHome(isolated);
const home={...isolated,runtime};
execFileSync(join(runtime,"python/bin/python3"),["-I","-B",join(import.meta.dirname,"test-joined-spline-support.py")],{
	env:appCadEnvironment(home,childEnv(home)),stdio:"inherit",
});
const output=execFileSync(join(runtime,"python/bin/python3"),["-I","-B",join(import.meta.dirname,"test-contact-curved-patch.py")],{
	env:appNumericEnvironment(home,appCadEnvironment(home,childEnv(home))),encoding:"utf8",maxBuffer:1024*1024,
});
console.log(output.split("\n").filter(line=>line.startsWith("{")).join("\n"));
