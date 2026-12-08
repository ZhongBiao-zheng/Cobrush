// From prototypes/embedded-login (PROTO_DIR is a fresh mktemp -d):
// "$ELECTRON" electron/login-view.mjs --url "$SITE" --name local [--fixture-export]
import { app, BrowserWindow, WebContentsView } from "electron";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setup, fail } from "./common.mjs";

const {values, root, url, webPreferences} = setup({"fixture-export": {type: "boolean"}});
const fixtureExport = values["fixture-export"];
if (fixtureExport && (url.protocol !== "http:" || url.hostname !== "127.0.0.1"))
  throw Error("fixture_export_requires_loopback");

async function run() {
  await app.whenReady();
  const win = new BrowserWindow({width: 960, height: 640, webPreferences: {sandbox: true}});
  const view = new WebContentsView({webPreferences});
  win.contentView.addChildView(view);
  const resize = () => {
    const [width, height] = win.getContentSize();
    view.setBounds({x: 0, y: 0, width, height});
  };
  resize();
  win.on("resize", resize);
  const wc = view.webContents;
  win.on("closed", () => { if (!wc.isDestroyed()) wc.close(); });
  app.on("window-all-closed", () => app.quit());
  const printNames = async () => {
    const cookies = await wc.session.cookies.get({url: url.href});
    console.log(JSON.stringify({cookie_names: [...new Set(cookies.map(c => c.name))].sort()}));
  };
  if (!fixtureExport) wc.session.cookies.on("changed", () => { if (!wc.isDestroyed()) void printNames().catch(() => {}); });
  await wc.loadURL(url.href);
  await printNames();
  if (!fixtureExport) return;

  // Fixture generates public, known values. Export observed attributes only for
  // its named cookies; never serialize an account credential into the handoff.
  const authenticated = await wc.executeJavaScript(`
    (async () => {
      if (location.origin !== ${JSON.stringify(url.origin)} || document.title !== "本地登录实验") return false;
      document.querySelector("#login").click();
      for (let i = 0; i < 100; i++) {
        if (document.querySelector("#state").value === "已登录") return true;
        await new Promise(r => setTimeout(r, 50));
      }
      return false;
    })()`);
  if (!authenticated) throw Error("fixture_login_failed");
  const allowed = new Set(["sessionid","session_only","http_only","strict_site","partitioned"]);
  wc.debugger.attach("1.3");
  const {cookies} = await wc.debugger.sendCommand("Network.getCookies", {urls:[url.href]});
  wc.debugger.detach();
  const observed = cookies.filter(c => allowed.has(c.name) && c.value === "fixture" && c.domain === "127.0.0.1");
  await writeFile(path.join(root, "fixture-cookies.json"), JSON.stringify({origin:url.origin, cookies:observed}),
    {flag:"wx", mode:0o600});
  await wc.session.cookies.flushStore();
  console.log(JSON.stringify({experiment:"B_source", ok:true, cookie_names:observed.map(c => c.name).sort()}));
  app.quit();
}

run().catch(() => fail("login_view", "login_or_export_failed"));
