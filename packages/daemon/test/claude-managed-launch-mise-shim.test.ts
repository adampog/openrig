// A first `claude` on PATH that is a mise shim (symlink to the mise binary) must not be
// realpath'd to mise. Real ClaudeManagedLaunch.prepare() against private fake executables.
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";

const CHOICES = '  --permission-mode <mode>   Permission mode (choices: "acceptEdits", "auto", "default", "plan")';
const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function exe(file: string, body: string) { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); }

/** `mise` fake: `which claude` prints WHICH (or fails); anything else (incl. --help) prints no choices. */
function fixture(opts: { shim: boolean; which?: "ok" | "fail" }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-mise-shim-")));
  const cwd = path.join(root, "seat"); const shims = path.join(root, "mise", "shims"); const real = path.join(root, "installs");
  for (const d of [cwd, shims, real, path.join(root, "home")]) mkdirSync(d, { recursive: true });
  const realClaude = path.join(real, "claude");
  exe(realClaude, `printf '%s\\n' '${CHOICES}'`);
  const miseDir = path.join(root, "bin"); mkdirSync(miseDir);
  const miseBin = path.join(miseDir, "mise");
  exe(miseBin, opts.which === "fail" ? `[ "$1" = which ] && exit 1\n[ "$(basename "$0")" = claude ] && printf '%s\\n' '${CHOICES}' && exit 0\necho "mise help"` : `[ "$1" = which ] && echo '${realClaude}' && exit 0\necho "mise help"`);
  if (opts.shim) symlinkSync(miseBin, path.join(shims, "claude"));
  else { const plain = path.join(root, "plain"); mkdirSync(plain); exe(path.join(plain, "claude"), `printf '%s\\n' '${CHOICES}'`); }
  const db = new Database(":memory:"); open.push(db);
  db.exec(`CREATE TABLE nodes(id TEXT, runtime TEXT, cwd TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.prepare("INSERT INTO nodes VALUES ('node','claude-code',?)").run(cwd);
  db.exec("INSERT INTO bindings VALUES ('binding','node','seat','%1'); INSERT INTO occupant_tenures VALUES ('node','generation-1',1)");
  const managed = new ClaudeManagedLaunch(db, { PATH: `${opts.shim ? shims : path.join(root, "plain")}:/usr/bin:/bin`, HOME: path.join(root, "home") }, {});
  return { managed, realClaude, shim: opts.shim ? path.join(shims, "claude") : path.join(root, "plain", "claude"), miseBin };
}

describe("ClaudeManagedLaunch mise shim", () => {
  it("resolves a shim symlinked to mise through `mise which claude`", async () => {
    const f = fixture({ shim: true, which: "ok" });
    const p = await f.managed.prepare({ nodeId: "node" }, "auto");
    expect(p.executable).toBe(f.realClaude);
  });

  it("falls back to executing the shim path, never mise itself, when `mise which` fails", async () => {
    const f = fixture({ shim: true, which: "fail" });
    const p = await f.managed.prepare({ nodeId: "node" }, "auto");
    expect(p.executable).toBe(f.shim);
    expect(p.executable).not.toBe(f.miseBin);
  });

  it("leaves a plain claude on PATH unchanged", async () => {
    const f = fixture({ shim: false });
    const p = await f.managed.prepare({ nodeId: "node" }, "auto");
    expect(p.executable).toBe(f.shim);
  });

  it("names the probed file when permission options are unavailable", async () => {
    const g = fixture({ shim: false });
    exe(g.shim, "exit 0");
    await expect(g.managed.prepare({ nodeId: "node" }, "auto")).rejects.toThrow(`Probed: ${g.shim} --help`);
  });
});
