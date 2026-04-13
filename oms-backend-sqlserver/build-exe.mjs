import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { rm, writeFile, mkdir, readdir } from "node:fs/promises";
import { execSync } from "node:child_process";

globalThis.require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function buildExe() {
  console.log("Step 1: Building CJS bundle with esbuild...\n");

  await rm(path.resolve(__dirname, "exe-build"), { recursive: true, force: true });
  await mkdir(path.resolve(__dirname, "exe-build"), { recursive: true });

  await esbuild({
    entryPoints: [path.resolve(__dirname, "src/index.ts")],
    platform: "node",
    bundle: true,
    format: "cjs",
    outdir: path.resolve(__dirname, "exe-build"),
    outExtension: { ".js": ".cjs" },
    logLevel: "info",
    external: ["*.node", "msnodesqlv8", "sharp", "canvas", "bufferutil", "utf-8-validate", "fsevents", "bcrypt"],
    sourcemap: false,
    minify: true,
    plugins: [esbuildPluginPino({ transports: ["pino-pretty"] })],
    banner: {
      js: `globalThis.__filename = __filename;
globalThis.__dirname = __dirname;
`,
    },
  });

  await esbuild({
    entryPoints: [path.resolve(__dirname, "setup.mjs")],
    platform: "node",
    bundle: true,
    format: "cjs",
    outdir: path.resolve(__dirname, "exe-build/setup-out"),
    outExtension: { ".js": ".cjs" },
    logLevel: "info",
    external: ["*.node", "msnodesqlv8"],
    sourcemap: false,
    minify: true,
    banner: {
      js: `globalThis.__filename = __filename;
globalThis.__dirname = __dirname;
`,
    },
  });

  const exeBuildFiles = await readdir(path.resolve(__dirname, "exe-build"));
  console.log("\nBuild output files:", exeBuildFiles.join(", "));

  console.log("\nStep 2: Creating .exe files with pkg...\n");

  await mkdir(path.resolve(__dirname, "release"), { recursive: true });

  const serverEntry = path.resolve(__dirname, "exe-build/index.cjs");
  const setupEntry = path.resolve(__dirname, "exe-build/setup-out/setup.cjs");

  try {
    execSync(
      `npx @yao-pkg/pkg "${serverEntry}" --targets node18-win-x64 --output release/oms-server.exe --compress GZip`,
      { cwd: __dirname, stdio: "inherit" },
    );
    console.log("\n  oms-server.exe created!");
  } catch (e) {
    console.error("Failed to create with compression, trying without...");
    try {
      execSync(
        `npx @yao-pkg/pkg "${serverEntry}" --targets node18-win-x64 --output release/oms-server.exe`,
        { cwd: __dirname, stdio: "inherit" },
      );
      console.log("\n  oms-server.exe created!");
    } catch (e2) {
      console.error("pkg failed:", e2.message);
      console.log("\nAlternative: You can run the server without .exe using:");
      console.log("  node exe-build/index.cjs");
    }
  }

  try {
    execSync(
      `npx @yao-pkg/pkg "${setupEntry}" --targets node18-win-x64 --output release/oms-setup.exe`,
      { cwd: __dirname, stdio: "inherit" },
    );
    console.log("  oms-setup.exe created!");
  } catch (e) {
    console.error("pkg setup failed:", e.message);
    console.log("Alternative: node exe-build/setup-out/setup.cjs");
  }

  const envTemplate = `# OMS Backend SQL Server Configuration
# Edit these values to match your SQL Server setup

MSSQL_HOST=localhost\\SQLEXPRESS
MSSQL_PORT=1433
MSSQL_USER=sa
MSSQL_PASSWORD=YourPasswordHere
MSSQL_DATABASE=oms
MSSQL_TRUSTED=false

# Server port (default: 8080)
PORT=8080

# Session secret (change this to a random string)
SESSION_SECRET=change-me-to-something-random
`;
  await writeFile(path.resolve(__dirname, "release/.env.example"), envTemplate);

  const readme = `# OMS Server - Setup Guide

## Files:
- oms-server.exe  -> Main API server
- oms-setup.exe   -> Database setup (run once)
- .env.example    -> Configuration template

## Steps:

### 1. Configure
Copy .env.example to .env and edit your SQL Server details:
  copy .env.example .env
  notepad .env

### 2. Setup Database (first time only)
  oms-setup.exe
This creates the database, tables, and default users.

### 3. Run Server
  oms-server.exe
Server starts on http://localhost:8080

### 4. Default Login
  Username: admin
  Password: admin123

## Notes:
- SQL Server must be running before starting the server
- The .env file must be in the same folder as the .exe files
- Port can be changed in .env (PORT=8080)
`;
  await writeFile(path.resolve(__dirname, "release/README.txt"), readme);

  console.log(`
========================================
  Build Complete!

  Output: release/
    oms-server.exe (API Server)
    oms-setup.exe  (DB Setup)
    .env.example   (Config Template)
    README.txt     (Instructions)

  Distribute the release/ folder
  to your users!
========================================
`);
}

buildExe().catch((err) => {
  console.error(err);
  process.exit(1);
});
