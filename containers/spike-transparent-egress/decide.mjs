// The control plane's decide socket, for the spike: three made-up tokens stand for an agent in each sandbox network mode.
import fs from "node:fs";
import http from "node:http";

const SOCKET = "/run/egress/decide.sock";
const WHITELIST = ["example.com", "github.com", "codeload.github.com", "pypi.org", "files.pythonhosted.org"];
const decide = ({ token, host }) => {
  if (token === "spike-any") return { decision: "allow", localNetworks: "none" };
  if (token === "spike-whitelist" && WHITELIST.includes(host)) return { decision: "allow", localNetworks: "none" };
  if (token === "spike-whitelist") return { decision: "deny", message: `spike: ${host} is not on the whitelist.` };
  return { decision: "deny", message: "spike: this agent's sandbox network is Block." };
};
fs.rmSync(SOCKET, { force: true });
http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const request = JSON.parse(body);
      const answer = decide(request);
      console.log(JSON.stringify({ decide: request.host, port: request.port, token: request.token, ...answer }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  })
  .listen(SOCKET, () => console.log("decide listening"));
