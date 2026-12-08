"""A locator resolves to a session and a backend node ID, never a cached DOM handle."""
from dataclasses import dataclass
import json


@dataclass(frozen=True)
class Node:
    session: str
    backend: int


def normalized(text):
    return " ".join(text.split())


def name_matches(name, rule):
    value = normalized(name)
    if "name_contains" in rule and normalized(rule["name_contains"]) not in value:
        return False
    names = rule.get("names", [rule["name"]] if "name" in rule else [])
    return not names or value in map(normalized, names)


# Query each open shadow root; node references stay inside Chrome.
QUERY = """(rule => {
  const matches = [];
  const norm = s => (s || '').trim().replace(/\\s+/g, ' ');
  function visit(root) {
    for (const el of root.querySelectorAll('*')) {
      if (rule.css && el.matches(rule.css) ||
          rule.placeholder && norm(el.getAttribute('placeholder')) === norm(rule.placeholder) ||
          rule.label && (norm(el.getAttribute('aria-label')) === norm(rule.label) ||
                         Array.from(el.labels || []).some(l => norm(l.textContent) === norm(rule.label)))) {
        matches.push(el);
      }
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  }
  visit(document);
  return matches;
})"""

VISIBLE = """function() {
  const s = getComputedStyle(this), r = this.getBoundingClientRect();
  return this.isConnected && s.display !== 'none' && !['hidden','collapse'].includes(s.visibility)
      && Number(s.opacity) > 0 && r.width > 0 && r.height > 0;
}"""
HIT = """function(x,y) {
  if (this.matches(':disabled') || this.closest('[aria-disabled=true]')) return false;
  let el = document.elementFromPoint(x,y);
  while (el?.shadowRoot) {
    const child = el.shadowRoot.elementFromPoint(x,y);
    if (!child || child === el) break;
    el = child;
  }
  while (el) {
    if (el === this) return true;
    el = el.parentElement || el.getRootNode().host;
  }
  return false;
}"""
FOCUSED = """function() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el === this || this.contains(el);
}"""
VALUE = "function(){ return this.value ?? this.innerText ?? ''; }"


def query(page, sid, rule):
    if "role" in rule or "label" in rule:
        doc = page._send("DOM.getDocument", session=sid)["root"]["nodeId"]
        params = {"nodeId": doc}
        if "role" in rule:
            params["role"] = "image" if rule["role"] == "img" else rule["role"]
        rows = page._send("Accessibility.queryAXTree", params, session=sid)["nodes"]
        criteria = {"name": rule["label"]} if "label" in rule else rule
        hits = [Node(sid, row["backendDOMNodeId"]) for row in rows if row.get("backendDOMNodeId")
                and not row.get("ignored") and name_matches(row.get("name", {}).get("value", ""), criteria)
                and ("label" not in rule or row.get("role", {}).get("value") in
                     {"textbox", "combobox", "button", "checkbox", "radio", "slider", "searchbox"})]
        if hits or "role" in rule:
            return hits
    group = "cobrush-find"
    try:
        result = page._send("Runtime.evaluate", {"expression": QUERY + "(" + json.dumps(rule) + ")",
                                                "objectGroup": group}, session=sid)
        oid = result["result"].get("objectId")
        if not oid or result.get("exceptionDetails"):
            return []
        props = page._send("Runtime.getProperties", {"objectId": oid, "ownProperties": True}, session=sid)
        hits = []
        for prop in props["result"]:
            if prop["name"].isdigit():
                desc = page._send("DOM.describeNode", {"objectId": prop["value"]["objectId"]}, session=sid)
                hits.append(Node(sid, desc["node"]["backendNodeId"]))
        return hits
    finally:
        page._send("Runtime.releaseObjectGroup", {"objectGroup": group}, session=sid)
