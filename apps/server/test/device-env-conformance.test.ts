// pi-durable's ExecutionEnv conformance suite over a device link (ADR 0033, ticket 08): a RemoteExecutionEnv on a
// pi-env Connection whose transport is DeviceLinks.openStream, to a fake device that pipes the stream to a local
// `pi-env serve`. It takes a few seconds, so it runs wherever the package ships a daemon for the machine.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceLinks } from "../src/devices/links.ts";
import { systemClock } from "../src/util/clock.ts";
import { nullLogger } from "../src/util/log.ts";
import { FakeEnvDevice, piEnvBinary } from "./helpers/fake-env-device.ts";

const enabled = piEnvBinary() !== undefined;

describe.skipIf(!enabled)("ExecutionEnv conformance over a device link", () => {
  const links = new DeviceLinks({ clock: systemClock, log: nullLogger });
  let device: FakeEnvDevice;
  let connection: Connection;

  beforeAll(() => {
    device = new FakeEnvDevice(links);
    device.link();
    connection = new Connection({
      transport: async (token, events) => {
        const stream = await links.openStream(device.id, "env", { token });
        stream.onData((bytes) => events.data(bytes));
        stream.onEnd((reason) => events.end(reason));
        return { write: (bytes) => stream.write(bytes), close: () => stream.close() };
      },
    });
  });
  afterAll(async () => {
    await connection.close();
    device.drop();
  });

  it("reaches the daemon through the link", async () => {
    const info = await connection.info();
    expect(info.protocol).toBe(1);
    expect(device.opened).toEqual(["env"]);
  });

  registerEnvConformance(
    { describe, expect, it },
    "RemoteExecutionEnv over DeviceLinks",
    async (use) => {
      const dir = await mkdtemp(join(tmpdir(), "rei-device-env-"));
      try {
        await use(new RemoteExecutionEnv({ connection, id: "pi-env:device-test", cwd: dir }));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    { listFiles: true },
  );
});
