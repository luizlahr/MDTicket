import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveRoot } from "./root.ts";

const noEnv = {};

async function tempDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "mdt-root-")));
}

async function writeConfig(projectDir: string): Promise<string> {
  const issues = join(projectDir, ".issues");
  await mkdir(issues, { recursive: true });
  await writeFile(join(issues, "config.yaml"), "prefix: MDT\n");
  return issues;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

test("walks up from a nested directory outside git", async () => {
  const project = await tempDir();
  const issues = await writeConfig(project);
  const nested = join(project, "a", "b");
  await mkdir(nested, { recursive: true });

  assert.equal(await resolveRoot(nested, noEnv), issues);
});

test("MDTICKET_ROOT accepts the .issues dir or the project dir, relative to cwd", async () => {
  const project = await tempDir();
  const issues = await writeConfig(project);
  const elsewhere = await tempDir();

  assert.equal(await resolveRoot(elsewhere, { MDTICKET_ROOT: issues }), issues);
  assert.equal(await resolveRoot(elsewhere, { MDTICKET_ROOT: project }), issues);
  assert.equal(await resolveRoot(project, { MDTICKET_ROOT: "." }), issues);
});

test("MDTICKET_ROOT pointing nowhere is an error, not a fallback", async () => {
  const project = await tempDir();
  await writeConfig(project);

  await assert.rejects(resolveRoot(project, { MDTICKET_ROOT: join(project, "missing") }), {
    name: "MdtError",
    code: "root_not_found",
  });
});

test("inside a git worktree, resolves to the main checkout's .issues", async () => {
  const main = await tempDir();
  const issues = await writeConfig(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  const worktree = join(await tempDir(), "wt");
  git(main, "worktree", "add", "-q", worktree);
  const nested = join(worktree, "src");
  await mkdir(nested);

  assert.equal(await resolveRoot(join(worktree, ".issues"), noEnv), issues);
  assert.equal(await resolveRoot(nested, noEnv), issues);
});

test("inside git without a root-level .issues, falls back to walking up", async () => {
  const repo = await tempDir();
  git(repo, "init", "-q");
  const issues = await writeConfig(join(repo, "packages", "app"));
  const nested = join(repo, "packages", "app", "src");
  await mkdir(nested);

  assert.equal(await resolveRoot(nested, noEnv), issues);
});

test("no config anywhere is a root_not_found error", async () => {
  await assert.rejects(resolveRoot(await tempDir(), noEnv), { name: "MdtError", code: "root_not_found" });
});
