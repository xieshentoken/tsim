/** Stages the private macOS helper without running the upstream installer or helper. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export const COMPUTER_USE_PACKAGE_VERSION = "0.5.1";
export const COMPUTER_USE_HELPER_BUNDLE_ID = "com.thermalsim.pi-computer-use";
export const COMPUTER_USE_HELPER_NAME = "pi-computer-use.app";
export const COMPUTER_USE_ASSET_MANIFEST = "assets.json";
const LICENSE_NAME = "LICENSE.pi-computer-use";
const executableRelativePath = `${COMPUTER_USE_HELPER_NAME}/Contents/MacOS/bridge`;

export interface ComputerUseAssetManifest {
	format: "thermalsim-computer-use-assets";
	schemaVersion: 1;
	package: { name: "@injaneity/pi-computer-use"; version: string; source: string };
	helper: { platform: "darwin"; bundleId: string; appPath: string; executable: string; signing: "adhoc" | "identity" };
	sourceExecutableSha256: string;
	files: Record<string, string>;
}

export interface ComputerUseAssetOptions {
	/** Defaults to the dependency in this application's node_modules. */
	packageRoot?: string;
	/** Developer ID identity for a release; local builds use an ad-hoc signature. */
	signingIdentity?: string;
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const portable = (path: string) => path.split(sep).join("/");

function assertPlainFile(path: string): void {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular computer-use asset: ${path}`);
}

function rejectLinkedParents(path: string): void {
	for (let current = resolve(path);;) {
		if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Linked computer-use asset destination is not supported: ${current}`);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

function helperFiles(root: string, dir = join(root, COMPUTER_USE_HELPER_NAME)): string[] {
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid computer-use helper directory: ${dir}`);
	return readdirSync(dir).sort().flatMap((name) => {
		const path = join(dir, name), entry = lstatSync(path);
		if (entry.isSymbolicLink()) throw new Error(`Linked computer-use helper asset is not supported: ${path}`);
		if (entry.isDirectory()) return helperFiles(root, path);
		if (!entry.isFile()) throw new Error(`Invalid computer-use helper asset: ${path}`);
		return [portable(relative(root, path))];
	});
}

function assetPath(directory: string, path: string): string {
	if (isAbsolute(path) || path.includes("\\") || path.split("/").some((part) => part === ".." || part === "." || part === "")) throw new Error(`Invalid computer-use manifest path: ${path}`);
	return join(directory, path);
}

/** Verifies hashes and a relocatable manifest; it never starts the helper or asks for permissions. */
export function verifyComputerUseAssets(directory: string): ComputerUseAssetManifest {
	const manifestPath = join(directory, COMPUTER_USE_ASSET_MANIFEST);
	assertPlainFile(manifestPath);
	const value: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
	const manifest = value as ComputerUseAssetManifest;
	if (!manifest || manifest.format !== "thermalsim-computer-use-assets" || manifest.schemaVersion !== 1 ||
		manifest.package?.name !== "@injaneity/pi-computer-use" || manifest.package?.version !== COMPUTER_USE_PACKAGE_VERSION ||
		manifest.helper?.platform !== "darwin" || manifest.helper.bundleId !== COMPUTER_USE_HELPER_BUNDLE_ID ||
		manifest.helper.appPath !== COMPUTER_USE_HELPER_NAME || manifest.helper.executable !== executableRelativePath ||
		!["adhoc", "identity"].includes(manifest.helper.signing) || !/^[a-f0-9]{64}$/.test(manifest.sourceExecutableSha256 ?? "") ||
		!manifest.files || Array.isArray(manifest.files) || typeof manifest.files !== "object") throw new Error("Invalid computer-use asset manifest.");
	const actualFiles = [...helperFiles(directory), LICENSE_NAME].sort();
	if (JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(actualFiles)) throw new Error("Computer-use asset manifest has incomplete or unexpected files.");
	for (const [path, expected] of Object.entries(manifest.files)) {
		if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Invalid computer-use asset hash: ${path}`);
		const fullPath = assetPath(directory, path);
		assertPlainFile(fullPath);
		if (sha256(fullPath) !== expected) throw new Error(`Computer-use asset hash mismatch: ${path}`);
	}
	accessSync(join(directory, executableRelativePath), constants.X_OK);
	const plist = readFileSync(join(directory, COMPUTER_USE_HELPER_NAME, "Contents", "Info.plist"), "utf8");
	if (!plist.includes(`<key>CFBundleIdentifier</key><string>${COMPUTER_USE_HELPER_BUNDLE_ID}</string>`)) throw new Error("Computer-use helper identity mismatch.");
	return manifest;
}

export async function stageComputerUseAssets(outputDir: string, options: ComputerUseAssetOptions = {}): Promise<{ directory: string; helperApp: string; changed: boolean; manifest: ComputerUseAssetManifest }> {
	if (process.platform !== "darwin") throw new Error("Staging the macOS computer-use helper requires macOS codesign.");
	const output = resolve(outputDir);
	const packageRoot = resolve(options.packageRoot ?? dirname(fileURLToPath(import.meta.resolve("@injaneity/pi-computer-use/package.json"))));
	const packageData = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	if (packageData.name !== "@injaneity/pi-computer-use" || packageData.version !== COMPUTER_USE_PACKAGE_VERSION) throw new Error(`Expected @injaneity/pi-computer-use ${COMPUTER_USE_PACKAGE_VERSION}.`);
	const outputFromPackage = relative(packageRoot, output);
	if (outputFromPackage === "" || (!outputFromPackage.startsWith(`..${sep}`) && outputFromPackage !== ".." && !isAbsolute(outputFromPackage))) throw new Error("Computer-use output must be outside its source package.");
	rejectLinkedParents(output);
	const helper = join(output, COMPUTER_USE_HELPER_NAME);
	for (const path of [helper, join(output, LICENSE_NAME), join(output, COMPUTER_USE_ASSET_MANIFEST)]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Linked computer-use asset destination is not supported: ${path}`);
	}
	const universal = join(packageRoot, "prebuilt", "macos", "universal", COMPUTER_USE_HELPER_NAME, "Contents", "MacOS", "bridge");
	const source = existsSync(universal) ? universal : join(packageRoot, "prebuilt", "macos", process.arch, "bridge");
	const license = join(packageRoot, "LICENSE");
	assertPlainFile(source); assertPlainFile(license);
	const sourceHash = sha256(source), licenseHash = sha256(license);
	const signingIdentity = options.signingIdentity ?? "-";
	const signing = signingIdentity === "-" ? "adhoc" : "identity";
	if (existsSync(join(output, COMPUTER_USE_ASSET_MANIFEST))) {
		const existing = verifyComputerUseAssets(output);
		// Explicit signing identities are reapplied so a changed release certificate
		// cannot silently reuse assets signed with a previous identity.
		if (signing === "adhoc" && existing.sourceExecutableSha256 === sourceHash && existing.helper.signing === signing && existing.files[LICENSE_NAME] === licenseHash) {
			await run("/usr/bin/codesign", ["--verify", "--strict", helper]);
			return { directory: output, helperApp: helper, changed: false, manifest: existing };
		}
	} else if (existsSync(helper) || existsSync(join(output, LICENSE_NAME))) throw new Error("Refusing to replace unrecognized computer-use assets.");
	mkdirSync(output, { recursive: true });
	const staging = mkdtempSync(join(output, ".assets-"));
	try {
		const stagedHelper = join(staging, COMPUTER_USE_HELPER_NAME);
		mkdirSync(join(stagedHelper, "Contents", "MacOS"), { recursive: true });
		copyFileSync(source, join(staging, executableRelativePath));
		chmodSync(join(staging, executableRelativePath), 0o755);
		const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${COMPUTER_USE_HELPER_BUNDLE_ID}</string>
<key>CFBundleName</key><string>ThermalSim Computer Use</string>
<key>CFBundleDisplayName</key><string>ThermalSim Computer Use</string>
<key>CFBundleExecutable</key><string>bridge</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${COMPUTER_USE_PACKAGE_VERSION}</string>
<key>CFBundleVersion</key><string>${COMPUTER_USE_PACKAGE_VERSION}</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
</dict></plist>\n`;
		writeFileSync(join(stagedHelper, "Contents", "Info.plist"), plist);
		copyFileSync(license, join(staging, LICENSE_NAME));
		await run("/usr/bin/codesign", ["--force", "--sign", signingIdentity, "--identifier", COMPUTER_USE_HELPER_BUNDLE_ID, "--timestamp=none", stagedHelper]);
		await run("/usr/bin/codesign", ["--verify", "--strict", stagedHelper]);
		const manifest: ComputerUseAssetManifest = {
			format: "thermalsim-computer-use-assets", schemaVersion: 1,
			package: { name: "@injaneity/pi-computer-use", version: COMPUTER_USE_PACKAGE_VERSION, source: "https://github.com/injaneity/pi-computer-use" },
			helper: { platform: "darwin", bundleId: COMPUTER_USE_HELPER_BUNDLE_ID, appPath: COMPUTER_USE_HELPER_NAME, executable: executableRelativePath, signing },
			sourceExecutableSha256: sourceHash,
			files: Object.fromEntries([...helperFiles(staging), LICENSE_NAME].sort().map((path) => [path, sha256(join(staging, path))])),
		};
		writeFileSync(join(staging, COMPUTER_USE_ASSET_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
		verifyComputerUseAssets(staging);
		// Only these generated assets are replaced; unrelated worker bundles remain intact.
		if (existsSync(helper)) rmSync(helper, { recursive: true });
		renameSync(stagedHelper, helper);
		renameSync(join(staging, LICENSE_NAME), join(output, LICENSE_NAME));
		renameSync(join(staging, COMPUTER_USE_ASSET_MANIFEST), join(output, COMPUTER_USE_ASSET_MANIFEST));
		return { directory: output, helperApp: helper, changed: true, manifest };
	} finally { rmSync(staging, { recursive: true, force: true }); }
}
