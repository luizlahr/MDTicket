import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { MdtError } from "./parse.ts";
import type { IssuesRoot } from "./types.ts";

const run = promisify(execFile);

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function issuesRootIn(issuesDir: string): Promise<IssuesRoot | undefined> {
  if (!(await exists(join(issuesDir, "config.yaml")))) return undefined;
  const canonical = await realpath(issuesDir);
  return isIssuesRoot(canonical) ? canonical : undefined;
}

function isIssuesRoot(path: string): path is IssuesRoot {
  return resolve(path) === path;
}

async function mainCheckout(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
    return dirname(stdout.trim());
  } catch {
    return undefined;
  }
}

export async function resolveRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<IssuesRoot> {
  const override = env["MDTICKET_ROOT"];
  if (override !== undefined && override !== "") {
    const dir = resolve(cwd, override);
    const root = (await issuesRootIn(dir)) ?? (await issuesRootIn(join(dir, ".issues")));
    if (root === undefined) {
      throw new MdtError("root_not_found", `MDTICKET_ROOT=${override} has no config.yaml or .issues/config.yaml`);
    }
    return root;
  }

  const main = await mainCheckout(cwd);
  if (main !== undefined) {
    const root = await issuesRootIn(join(main, ".issues"));
    if (root !== undefined) return root;
  }

  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const root = await issuesRootIn(join(dir, ".issues"));
    if (root !== undefined) return root;
    if (dirname(dir) === dir) break;
  }
  throw new MdtError("root_not_found", `no .issues/config.yaml found from ${cwd}; run mdticket init`);
}
