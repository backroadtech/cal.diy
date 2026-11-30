import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(__dirname, "../../../..");
const cliRoot = path.join(repoRoot, "packages", "app-store-cli");
const appStoreRoot = path.join(repoRoot, "packages", "app-store");
const yarnRelease = path.join(
  repoRoot,
  ".yarn",
  "releases",
  "yarn-4.12.0.cjs"
);

function executeYarn(args: string[], cwd: string): void {
  const info = fs.lstatSync(yarnRelease);

  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    fs.realpathSync(yarnRelease) !== fs.realpathSync(repoRoot) +
      path.sep + path.join(".yarn", "releases", "yarn-4.12.0.cjs")
  ) {
    throw new Error("Invalid pinned Yarn release");
  }

  execFileSync(process.execPath, [yarnRelease, ...args], {
    cwd,
    stdio: "inherit",
    shell: false,
    env: {
      ...process.env,
      YARN_IGNORE_PATH: "1",
    },
  });
}

export function installWorkspaceDependencies(): void {
  executeYarn(["install"], repoRoot);
}

export function generateWorkspaceAppFiles(): void {
  executeYarn(
    ["ts-node", "--transpile-only", "src/build.ts"],
    cliRoot
  );
}

export function formatGeneratedAppFile(filePath: string): void {
  const root = fs.realpathSync(appStoreRoot);
  const resolved = path.resolve(filePath);
  const info = fs.lstatSync(resolved);

  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink > 1 ||
    path.dirname(fs.realpathSync(resolved)) !== root
  ) {
    throw new Error("Invalid generated application file");
  }

  executeYarn(
    [
      "biome",
      "format",
      "--write",
      "--no-errors-on-unmatched",
      resolved,
    ],
    repoRoot
  );
}
