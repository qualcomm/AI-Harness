// Assembles apps/desktop/stage/ for electron-builder (extraResources -> resources/):
//   stage/runtime/node.exe  portable Node for win32-arm64 (official build)
//   stage/harness/          the AI-Harness npm package with its production dependencies
// Run on a Windows ARM64 machine after `pnpm build && pnpm ui:build` in the repo root,
// so native dependencies resolve to win32-arm64 binaries.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const stageDir = path.join(desktopDir, "stage");
const cacheDir = path.join(desktopDir, ".cache");
const NODE_MAJOR = process.env.NODE_MAJOR ?? "22";
const SYSTEM_TAR = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

function fail(message) {
  console.error(`stage: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    fail(`${path.basename(command)} ${args.join(" ")} exited with ${result.status ?? result.error}`);
  }
}

async function download(url, file) {
  console.log(`stage: downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    fail(`GET ${url} -> HTTP ${res.status}`);
  }
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** Official win-arm64 Node, extracted under .cache; returns the extracted directory. */
async function ensureNode() {
  fs.mkdirSync(cacheDir, { recursive: true });
  const index = await (await fetch("https://nodejs.org/dist/index.json")).json();
  const entry = index.find(
    (e) => e.version.startsWith(`v${NODE_MAJOR}.`) && e.files.includes("win-arm64-zip"),
  );
  if (!entry) {
    fail(`no Node v${NODE_MAJOR}.x win-arm64 build found`);
  }
  const name = `node-${entry.version}-win-arm64`;
  const extracted = path.join(cacheDir, name);
  if (fs.existsSync(path.join(extracted, "node.exe"))) {
    return extracted;
  }

  const zip = path.join(cacheDir, `${name}.zip`);
  await download(`https://nodejs.org/dist/${entry.version}/${name}.zip`, zip);
  const sums = await (await fetch(`https://nodejs.org/dist/${entry.version}/SHASUMS256.txt`)).text();
  const expected = sums.split("\n").find((l) => l.endsWith(`${name}.zip`))?.split(/\s+/)[0];
  const actual = createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  if (!expected || expected !== actual) {
    fail(`checksum mismatch for ${name}.zip (expected ${expected}, got ${actual})`);
  }
  run(SYSTEM_TAR, ["-xf", zip, "-C", cacheDir]);
  return extracted;
}

function checkBuilt() {
  const required = ["dist/index.js", "dist/control-ui/index.html", "openclaw.mjs"];
  const missing = required.filter((f) => !fs.existsSync(path.join(repoRoot, f)));
  if (missing.length > 0) {
    fail(`missing ${missing.join(", ")}; run "pnpm build && pnpm ui:build" in the repo root first`);
  }
}

async function main() {
  if (process.arch !== "arm64") {
    console.warn(`stage: running on ${process.arch}; native dependencies will not be win32-arm64`);
  }
  checkBuilt();
  const nodeDir = await ensureNode();
  const nodeExe = path.join(nodeDir, "node.exe");
  const npmCli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  // Use the bundled Node for npm and for lifecycle scripts, so installs never pick up another arch.
  const env = { ...process.env, PATH: `${nodeDir}${path.delimiter}${process.env.PATH}` };

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "runtime"), { recursive: true });
  fs.copyFileSync(nodeExe, path.join(stageDir, "runtime", "node.exe"));

  // npm applies the package.json "files" list. The repo's `prepare` script is shell-only
  // (command -v git) and fails under cmd.exe, so scripts are disabled for this step only.
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-pack-"));
  run(nodeExe, [npmCli, "pack", "--loglevel=error", "--pack-destination", packDir], {
    cwd: repoRoot,
    env: { ...env, npm_config_ignore_scripts: "true" },
  });
  const tarball = fs.readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tarball) {
    fail("npm pack produced no tarball");
  }
  run(SYSTEM_TAR, ["-xf", path.join(packDir, tarball), "-C", stageDir]);
  fs.renameSync(path.join(stageDir, "package"), path.join(stageDir, "harness"));
  fs.rmSync(packDir, { recursive: true, force: true });

  // The package postinstall restores bundled-plugin runtime dependencies.
  // --legacy-peer-deps: npm's peer-set resolver (arborist #loadPeerSet) crashes on this tree
  // with "Cannot read properties of null (reading 'edgesOut')". It also skips auto-installing
  // peers, so the required peer @napi-rs/canvas is installed explicitly afterwards.
  const harnessDir = path.join(stageDir, "harness");
  run(nodeExe, [npmCli, "install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
    cwd: harnessDir,
    env,
  });
  const pkg = JSON.parse(fs.readFileSync(path.join(harnessDir, "package.json"), "utf8"));
  const canvasSpec = pkg.peerDependencies?.["@napi-rs/canvas"];
  if (canvasSpec) {
    run(
      nodeExe,
      [npmCli, "install", `@napi-rs/canvas@${canvasSpec}`, "--no-save", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      { cwd: harnessDir, env },
    );
  }

  console.log(`stage: done -> ${stageDir}`);
}

await main();
