// From prototypes/embedded-login: node offline_input.mjs (DOM event replay, no browser).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("./demo.html", import.meta.url), "utf8");
const elements = new Map(), bodies = [];
function element(selector) {
  if (!elements.has(selector)) elements.set(selector, {
    style:{}, value:"", focus() {}, getContext() { return {drawImage() {}}; },
    getBoundingClientRect() { return {left:10, top:20, width:480, height:320}; },
    addEventListener(name, fn) { this["on" + name] = fn; },
  });
  return elements.get(selector);
}
let stream;
vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
  document:{querySelector:element}, setTimeout,
  Image: class { width = 480; height = 320; async decode() {} },
  EventSource: class { constructor() { stream = this; } addEventListener() {} },
  fetch: async (_, opts) => { bodies.push(JSON.parse(opts.body)); return {ok:true}; },
});
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
stream.onmessage({data:JSON.stringify({seq:1, jpeg:"", generation:1, width:960, height:640})});
await tick();
element("canvas").onclick({clientX:130, clientY:260});
const ime = element("textarea");
ime.oncompositionstart();
ime.value = "li";
ime.oninput({isComposing:true});
ime.value = "离线中文";
ime.oncompositionend({data:"离线中文"});
ime.oninput({isComposing:false});
await tick();
ime.value = "粘贴文本";
ime.oninput({inputType:"insertFromPaste"});
ime.onkeydown({key:"Backspace", code:"Backspace", preventDefault() {}});
await tick();
assert.deepEqual(bodies.map(b => b.type), ["click","insert_text","insert_text","key"]);
assert.deepEqual([bodies[0].x, bodies[0].y, bodies[0].width, bodies[0].height], [.25,.75,960,640]);
assert.deepEqual(bodies.slice(1,3).map(b => b.text), ["离线中文","粘贴文本"]);
assert.equal(bodies[3].code, "Backspace");
console.log(JSON.stringify({dom_event_replay:{half_scale_click:true, ime_commits:1, paste_commits:1, backspace:true}}));
