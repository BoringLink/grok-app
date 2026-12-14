import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const originalHome = homedir();
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const devHome = join(repoRoot, ".grok-app-dev");
const appHome = join(devHome, "app-data");
const grokHome = join(devHome, ".grok");
const packageManager = process.env.npm_execpath;

if (!packageManager) {
  throw new Error("pnpm must launch the isolated Grok Dev environment");
}

const packageManagerIsJavaScript = /\.[cm]?js$/i.test(packageManager);
const packageManagerCommand = packageManagerIsJavaScript
  ? process.execPath
  : packageManager;
const packageManagerArgs = packageManagerIsJavaScript ? [packageManager] : [];

/** Env the Rust build needs; `HOME` is redirected below, so toolchain paths come from the real home. */
const toolchainEnv = {
  CARGO_HOME: process.env.CARGO_HOME ?? join(originalHome, ".cargo"),
  RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(originalHome, ".rustup"),
  PATH: [join(originalHome, ".grok", "bin"), process.env.PATH]
    .filter(Boolean)
    .join(delimiter),
};

await mkdir(appHome, { recursive: true, mode: 0o700 });

const env = {
  ...process.env,
  ...toolchainEnv,
  HOME: devHome,
  USERPROFILE: devHome,
  GROK_APP_HOME: appHome,
  GROK_HOME: grokHome,
  // macOS 侧浏览器只有 CEF 引擎：dev 与打包产物跑同一套引擎（见 docs/BUILD.md）。
  CEF_PATH: process.env.CEF_PATH ?? join(originalHome, ".local/share/cef"),
};

if (process.platform === "darwin") {
  // CEF 只在真正的 `.app` bundle 里能解析 framework / ICU / helper，所以 dev 用 cargo runner
  // 把 debug 二进制装进 bundle 再启动（scripts/cef-dev-run.sh）。helper 先在这里构建好。
  const helper = spawnSync(
    "cargo",
    ["build", "--manifest-path", join(repoRoot, "src-tauri/cef-helper/Cargo.toml")],
    { cwd: repoRoot, stdio: "inherit", env },
  );
  if (helper.status !== 0) {
    console.error("Failed to build the CEF helper — see docs/BUILD.md");
    process.exit(helper.status ?? 1);
  }
  const triple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  env[`CARGO_TARGET_${triple.toUpperCase().replace(/-/g, "_")}_RUNNER`] = join(
    repoRoot,
    "scripts/cef-dev-run.sh",
  );
}

const child = spawn(
  packageManagerCommand,
  [
    ...packageManagerArgs,
    "exec",
    "tauri",
    "dev",
    "--config",
    "src-tauri/tauri.dev.conf.json",
    ...process.argv.slice(2),
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env,
  },
);

child.on("error", (error) => {
  console.error("Failed to start Grok Dev:", error);
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
