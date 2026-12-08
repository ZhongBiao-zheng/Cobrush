import json
import queue

from character_workflow.lib.web_bridge.errors import DISCONNECTED, WebBridgeError


class FakeTransport:
    def __init__(self):
        self.commands = queue.Queue()
        self.incoming = queue.Queue()

    def send(self, payload):
        self.commands.put(json.loads(payload))

    def recv(self, timeout):
        try:
            data = self.incoming.get(timeout=timeout)
        except queue.Empty:
            return None
        if data is None:
            raise WebBridgeError(DISCONNECTED)
        return json.dumps(data)

    def close(self):
        self.incoming.put(None)

    def reply(self, command, result):
        self.incoming.put({"id": command["id"], "result": result})

    def event(self, method, sid=None, **params):
        self.incoming.put({"method": method, "sessionId": sid, "params": params})
