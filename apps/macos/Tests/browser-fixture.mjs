// Run this module from a test directory with the ws package installed.
import http from "node:http";
import { WebSocketServer } from "ws";

const path = "/api/sessions/test/browser";
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer fixture-only" || req.headers["x-rei-client"] !== "macos/1") {
    res.writeHead(401).end();
    return;
  }
  const result = req.url.startsWith(`${path}/takeover`)
    ? { takeover: { id: "one", status: "active" } }
    : req.url.startsWith("/api/takeovers/one/end")
      ? { takeover: { id: "one", status: "done" } }
      : { window: true, url: "https://example.com", takeover: null };
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(result));
});
const ws = new WebSocketServer({ server, path: `${path}/live` });
ws.on("connection", (socket, request) => {
  if (request.headers.authorization !== "Bearer fixture-only") return socket.close(4401);
  socket.send(
    JSON.stringify({
      type: "hello",
      control: false,
      viewport: { width: 1024, height: 768 },
      url: "https://example.com",
    }),
  );
  socket.send(JSON.stringify({ type: "control", control: true }));
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.type === "text" && message.text === "東京")
      socket.send(JSON.stringify({ type: "dialog", kind: "confirm", message: "Received" }));
    if (message.type === "dialog" && message.accept) socket.send(JSON.stringify({ type: "closed" }));
  });
});
server.listen(18766, "127.0.0.1", () => console.log("Ready"));
