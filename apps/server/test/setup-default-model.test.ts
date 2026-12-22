import type { ProviderConnection } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startSignedIn, type TestServer } from "./helpers/server.ts";

const BUILT_IN = "gpt-6.1-sol";
const custom: ProviderConnection = {
  id: "mine",
  name: "My endpoint",
  kind: "openai-compatible",
  auth: "api_key",
  connected: true,
  baseUrl: "https://llm.example/v1",
  models: ["one", "two"],
};
const openai: ProviderConnection = {
  id: "openai",
  name: "OpenAI",
  kind: "openai",
  auth: "oauth",
  connected: true,
  models: [],
};

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

/** A fresh install behind a gateway that has these providers connected. */
async function install(connections: ProviderConnection[]) {
  const started = await startSignedIn({
    gatewayUrl: "http://gateway.test",
    fetchImpl: async (input) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      return pathname === "/providers"
        ? Response.json({ connections })
        : Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    },
  });
  server = started;
  const { client } = started;
  type Listed = { id: string; name: string; model: string };
  const agents = async () => (await client.get("/api/agents")).body.agents as Listed[];
  return {
    client,
    agents,
    assistant: async () => (await agents()).find((agent) => agent.name === "Assistant")!,
    choose: (model: string) => client.call("PUT", "/api/settings/models", { body: { default: model } }),
  };
}

describe("the model of the agent Rei comes with", () => {
  it("becomes the default the user picks, when no connected provider offers the built-in one", async () => {
    const rei = await install([custom]);
    expect((await rei.assistant()).model).toBe(BUILT_IN);
    expect((await rei.choose("mine/one")).status).toBe(200);
    expect((await rei.assistant()).model).toBe("mine/one");

    // From then on it is the agent's own, as every agent's is.
    expect((await rei.choose("mine/two")).status).toBe(200);
    expect((await rei.assistant()).model).toBe("mine/one");
  });

  it("stays when the built-in one works", async () => {
    const rei = await install([openai, custom]);
    await rei.choose("mine/one");
    expect((await rei.assistant()).model).toBe(BUILT_IN);
  });

  it("stays when the user has set it, and other agents always keep theirs", async () => {
    const rei = await install([custom]);
    const { id } = await rei.assistant();
    const made = await rei.client.post("/api/agents", { name: "Other", avatar: "bot:cat" });
    expect(made.body.agent.model).toBe(BUILT_IN);
    for (const model of ["mine/two", BUILT_IN])
      expect((await rei.client.call("PATCH", `/api/agents/${id}`, { body: { model } })).status).toBe(200);
    await rei.choose("mine/one");
    expect((await rei.agents()).map((agent) => agent.model)).toEqual([BUILT_IN, BUILT_IN]);
  });
});

it("refuses a default model that no connected provider offers", async () => {
  const rei = await install([custom]);
  const refused = await rei.choose("nope/x");
  expect([refused.status, refused.body.error.code]).toEqual([400, "model_unavailable"]);
  expect((await rei.client.get("/api/settings/models")).body.default).toBe(BUILT_IN);
});
