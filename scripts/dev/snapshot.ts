/**
 * Renders a finished case to PNG.
 * Usage: node scripts/dev/snapshot.ts <caseDir> <out.png> [title] [colormap] [light|dark]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseMeta } from "../../src/engine/analysis.ts";
import { findRuntime } from "../../src/engine/runtime.ts";
import { renderSnapshot } from "../../src/engine/snapshot.ts";
import { exportSurfaces } from "../../src/engine/surfaces.ts";
import { defaultVisible } from "../../src/app/shared/visibility.ts";
import type { ColormapId } from "../../src/app/shared/colormap.ts";
import { home } from "../lib/dev-home.ts";

const [caseDir, out, title, colormap, background] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")) as CaseMeta;
const runtime = findRuntime(home);
if (!runtime) throw new Error("OpenFOAM is not installed in the dev home");
const bundle = await exportSurfaces(runtime, caseDir, meta);
const kind = new Map(meta.plan.regions.map((r) => [r.name, r.kind]));
const visible = (p: Parameters<typeof defaultVisible>[0]) => defaultVisible(p, (r) => kind.get(r));
console.log(`${bundle.patches.length} patches (${bundle.patches.filter(visible).map((p) => `${p.region}/${p.patch}`).join(", ")}), ${bundle.rangeC.map((t) => t.toFixed(3)).join("–")} °C`);
writeFileSync(out, renderSnapshot(bundle, { title, visible, colormap: (colormap || undefined) as ColormapId | undefined, background: background === "dark" ? "dark" : "light" }));
