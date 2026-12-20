import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Run this Windows build command on Windows.");

const runtimeDlls = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
const versionOrder = new Intl.Collator("en", { numeric: true });

function redistRoots() {
  if (process.env.VCToolsRedistDir) return [process.env.VCToolsRedistDir];
  const vswhere = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const visualStudio = execFileSync(vswhere, [
    "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
    "-property", "installationPath",
  ], { encoding: "utf8" }).trim();
  if (!visualStudio) throw new Error("Install Visual Studio Build Tools with the x64 C++ toolchain.");
  const directory = join(visualStudio, "VC", "Redist", "MSVC");
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+(\.\d+)+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => versionOrder.compare(b, a))
    .map((version) => join(directory, version));
}

const crtDirectory = redistRoots().flatMap((root) => {
  const architecture = join(root, "x64");
  if (!existsSync(architecture)) return [];
  return readdirSync(architecture)
    .filter((name) => /^Microsoft\.VC\d+\.CRT$/.test(name))
    .map((name) => join(architecture, name));
}).find((directory) => runtimeDlls.every((name) => existsSync(join(directory, name))));

if (!crtDirectory) throw new Error("Could not find the x64 C++ runtime redistributable in Visual Studio.");

const tauriDirectory = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const target = join(tauriDirectory, "target");
mkdirSync(target, { recursive: true });
const temporaryDirectory = mkdtempSync(join(target, "windows-runtime-"));
try {
  // Use relative resource paths even when Visual Studio and the project are on different drives.
  const resourceDirectory = relative(tauriDirectory, temporaryDirectory).split(sep).join("/");
  const resources = { "resources/THIRD-PARTY-NOTICES.txt": "resources/THIRD-PARTY-NOTICES.txt" };
  for (const name of runtimeDlls) {
    copyFileSync(join(crtDirectory, name), join(temporaryDirectory, name));
    resources[`${resourceDirectory}/${name}`] = name;
  }
  const config = join(temporaryDirectory, "runtime.json");
  writeFileSync(config, JSON.stringify({ bundle: { resources } }));
  const tauri = fileURLToPath(new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url));
  // The configured Windows preview shares the mobile beta's allowance service.
  const env = { ...process.env };
  if (env.GITHUB_WORKFLOW === "Windows preview" && env.GITHUB_EVENT_NAME === "workflow_dispatch"
      && env.VITE_FIREBASE_PROJECT_ID === "chinotto") {
    env.VITE_CHINOTTO_AI_TESTFLIGHT = "1";
  }
  const result = spawnSync(process.execPath, [
    tauri, "build", "--target", "x86_64-pc-windows-msvc", "--no-sign", "--config", config,
    "--", "--no-default-features", "--locked",
  ], { stdio: "inherit", env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}
