import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// ONNX Runtime uses the C++ DLLs even when Rust links its own C runtime statically.
const resources = Object.fromEntries(runtimeDlls.map((name) => [join(crtDirectory, name), name]));
resources["resources/THIRD-PARTY-NOTICES.txt"] = "resources/THIRD-PARTY-NOTICES.txt";
const temporaryDirectory = mkdtempSync(join(tmpdir(), "chinotto-windows-"));
try {
  const config = join(temporaryDirectory, "runtime.json");
  writeFileSync(config, JSON.stringify({ bundle: { resources } }));
  const tauri = fileURLToPath(new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url));
  const result = spawnSync(process.execPath, [
    tauri, "build", "--target", "x86_64-pc-windows-msvc", "--no-sign", "--config", config,
    "--", "--no-default-features", "--locked",
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}
