// Shared by login-view.mjs and hidden-claim.mjs; see their launch commands.
import { app } from "electron";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export function setup(options) {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    url: { type: "string" }, name: { type: "string", default: "local" }, ...options,
  } });
  const url = new URL(values.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !/^[a-z0-9-]{1,48}$/.test(values.name)) throw Error("invalid_arguments");
  const root = realpathSync(process.env.PROTO_DIR);
  const temporary = [tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])];
  if (!temporary.some(dir => {
    const rel = path.relative(realpathSync(dir), root);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  })) throw Error("temporary_directory_required");
  const pkg = JSON.parse(readFileSync(new URL("../../../desktop/package.json", import.meta.url), "utf8"));
  if (process.versions.electron !== pkg.devDependencies.electron) throw Error("electron_version_mismatch");
  const data = path.join(root, "electron");
  mkdirSync(data, {recursive: true, mode: 0o700});
  app.setPath("userData", data);
  app.setPath("sessionData", data);
  return {values, root, url, webPreferences: {
    partition: "persist:proto-" + values.name, sandbox: true,
    contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  }};
}

export function fail(experiment, code) {
  console.log(JSON.stringify({experiment, ok: false, error: code}));
  app.exit(1);
}
