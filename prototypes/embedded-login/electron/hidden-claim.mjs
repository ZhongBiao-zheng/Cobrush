// From prototypes/embedded-login, reuse the login PROTO_DIR and --name:
// "$ELECTRON" electron/hidden-claim.mjs --url "$SITE" --match /commerce/v1/benefits/credit_receive [--dock-hide]
import { app, BrowserWindow } from "electron";
import { setup, fail } from "./common.mjs";

const {values, url, webPreferences} = setup({
  match: {type:"string", default:"/commerce/v1/benefits/credit_receive"},
  "dock-hide": {type:"boolean"},
});
if (!values.match) throw Error("missing_url_fragment");

async function run() {
  await app.whenReady();
  const dockBefore = app.dock?.isVisible() ?? null;
  if (values["dock-hide"]) app.dock?.hide();
  const win = new BrowserWindow({show:false, webPreferences});
  // 新建的 webContents 还没导航过时，debugger 的命令会一直不返回；先载入空白页。
  await win.loadURL("about:blank");
  const dbg = win.webContents.debugger;
  dbg.attach("1.3");
  const matches = new Map();
  let timer;
  try {
    await dbg.sendCommand("Network.enable");
    const response = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error("response_timeout")), 20000);
      dbg.on("message", async (_, method, params) => {
        const id = params.requestId;
        if (method === "Network.responseReceived" && params.response.url.includes(values.match)) {
          const headers = Object.entries(params.response.headers);
          matches.set(id, {status:params.response.status,
            fixture_login:headers.find(([key]) => key.toLowerCase() === "x-fixture-login")?.[1] ?? null});
        } else if (method === "Network.loadingFailed" && matches.has(id)) {
          reject(Error("response_failed"));
        } else if (method === "Network.loadingFinished" && matches.has(id)) {
          try {
            const {body, base64Encoded} = await dbg.sendCommand("Network.getResponseBody", {requestId:id});
            const payload = JSON.parse(base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body);
            if (!["number","string"].includes(typeof payload.ret)) throw Error("ret_missing");
            resolve({...matches.get(id), ret:payload.ret});
          } catch { reject(Error("missing_response_ret")); }
        }
      });
    });
    const [observed] = await Promise.all([response, win.loadURL(url.href)]);
    console.log(JSON.stringify({experiment:"A", ok:true, ...observed, window_visible:win.isVisible(),
      dock_hide:!!values["dock-hide"], dock_before:dockBefore, dock_after:app.dock?.isVisible() ?? null}));
  } finally {
    clearTimeout(timer);
    if (dbg.isAttached()) dbg.detach();
    win.destroy();
  }
  app.quit();
}
run().catch(() => fail("A", "navigation_or_capture_failed"));
