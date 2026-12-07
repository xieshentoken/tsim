import { realpathSync } from "node:fs";
import { join } from "node:path";
import { superviseTunnel } from "./tunnel-process.ts";

if (process.connected) {
	superviseTunnel(realpathSync(join(import.meta.dirname, "..", "..")));
}
