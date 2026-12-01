import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { build as bundle } from "esbuild";
import { build as buildWeb } from "vite";
import pkg from "../package.json" with { type: "json" };
import { isErrnoCode } from "../src/core/parse.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN = join(ROOT, "plugin");
const DIST = join(PLUGIN, "dist");
const MANIFEST = join(PLUGIN, ".claude-plugin", "plugin.json");
const PACKAGE_DIR = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//;
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:\.\w+)?$/i;

function manifest(): string {
  const { name, version, description, license, homepage, keywords } = pkg;
  const repository = "https://github.com/luizlahr/MDTicket";
  return `${JSON.stringify({ name, version, description, author: { name: pkg.author }, homepage, repository, license, keywords }, null, 2)}\n`;
}

function packageDirs(modules: Iterable<string>): Set<string> {
  return new Set([...modules].flatMap((path) => PACKAGE_DIR.exec(resolve(ROOT, path))?.[1] ?? []));
}

async function webModules(out: string): Promise<string[]> {
  const result = await buildWeb({
    configFile: join(ROOT, "web", "vite.config.ts"),
    logLevel: "warn",
    build: { outDir: join(out, "web"), emptyOutDir: true },
  });
  const outputs = Array.isArray(result) ? result : "output" in result ? [result] : [];
  return outputs.flatMap(({ output }) => output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : [])));
}

async function cliModules(out: string): Promise<string[]> {
  const { metafile } = await bundle({
    absWorkingDir: ROOT,
    entryPoints: ["src/cli/main.ts"],
    outfile: join(out, "mdticket.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    banner: { js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);' },
    metafile: true,
    logLevel: "warning",
  });
  return Object.keys(metafile.inputs);
}

async function licenses(dirs: Set<string>): Promise<string> {
  const entries = await Promise.all(
    [...dirs].map(async (dir) => {
      const { name, version, license } = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      const file = (await readdir(dir)).find((entry) => LICENSE_FILE.test(entry));
      const text = file === undefined ? `${license} (the package ships no license file)` : (await readFile(join(dir, file), "utf8")).trim();
      return { name: String(name), text: `## ${name} ${version}\n\n${text}\n` };
    }),
  );
  const sections = [...new Map(entries.map((entry) => [entry.name, entry.text])).entries()].sort(([a], [b]) => a.localeCompare(b));
  return `# Third-party licenses\n\nThe files in this directory bundle these packages.\n\n${sections.map(([, text]) => text).join("\n")}`;
}

async function buildDist(out: string): Promise<void> {
  const modules = [...(await webModules(out)), ...(await cliModules(out))];
  await writeFile(join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  await writeFile(join(out, "THIRD_PARTY_LICENSES.md"), await licenses(packageDirs(modules)));
}

async function hashes(dir: string): Promise<Map<string, string>> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return new Map();
    throw error;
  }
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return new Map(
    await Promise.all(
      files.map(async (file) => [relative(dir, file), createHash("sha256").update(await readFile(file)).digest("hex")] as const),
    ),
  );
}

async function staleFiles(fresh: string): Promise<string[]> {
  const [built, committed] = await Promise.all([hashes(fresh), hashes(DIST)]);
  const stale = [...new Set([...built.keys(), ...committed.keys()])]
    .filter((path) => built.get(path) !== committed.get(path))
    .map((path) => join("plugin", "dist", path));
  const currentManifest = await readFile(MANIFEST, "utf8").catch(() => "");
  return [...stale.sort(), ...(currentManifest === manifest() ? [] : [relative(ROOT, MANIFEST)])];
}

async function validate(path: string): Promise<boolean> {
  const where = relative(ROOT, path) || ".";
  try {
    const { stdout } = await promisify(execFile)("claude", ["plugin", "validate", "--strict", path]);
    process.stdout.write(stdout);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      process.stdout.write(`claude is not on PATH; skipped claude plugin validate ${where}\n`);
      return true;
    }
    const { stdout = "", stderr = "" } = error as { stdout?: string; stderr?: string };
    process.stderr.write(`claude plugin validate --strict ${where} failed:\n${stdout}${stderr}`);
    return false;
  }
}

const { values } = parseArgs({ options: { check: { type: "boolean" } } });
const temp = await mkdtemp(join(tmpdir(), "mdticket-release-"));
try {
  await buildDist(temp);
  if (values.check === true) {
    const stale = await staleFiles(temp);
    if (stale.length > 0) {
      process.stderr.write(`the plugin build is stale; run npm run release and commit:\n${stale.map((path) => `  ${path}\n`).join("")}`);
      process.exitCode = 1;
    } else {
      process.stdout.write("plugin/dist matches a fresh build\n");
    }
  } else {
    await rm(DIST, { recursive: true, force: true });
    await cp(temp, DIST, { recursive: true });
    await mkdir(dirname(MANIFEST), { recursive: true });
    await writeFile(MANIFEST, manifest());
    process.stdout.write(`built ${relative(ROOT, DIST)} for mdticket ${pkg.version}\n`);
    const valid = [await validate(PLUGIN), await validate(ROOT)];
    if (valid.includes(false)) process.exitCode = 1;
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
