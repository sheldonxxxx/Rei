import type { ClientKind, DeviceCodeRequest } from "@rei/protocol";
import { useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Input } from "@/components/primitives/input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { ago } from "../lib/time.ts";
import { InlineAlert } from "./InlineAlert.tsx";

const KIND_NAMES: Partial<Record<ClientKind, string>> = {
  linux: "Linux",
  macos: "Mac",
  windows: "Windows",
  ios: "iPhone or iPad",
  android: "Android",
  cli: "Command line",
};

/**
 * Sign-in by code (ADR 0035): a device with no screen, such as a Linux server running Rei Link, shows a code; the owner
 * types it here, checks what the device says about itself, and approves or refuses it. The code is typed, never taken
 * from a link, so approving needs both the device's screen and a signed-in client.
 */
export function ApproveDevice({
  api,
  onApproved,
}: {
  api: Pick<Api, "lookupDeviceCode" | "approveDeviceCode" | "denyDeviceCode">;
  onApproved?: () => void;
}) {
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<(DeviceCodeRequest & { code: string }) | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      await work();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }
  const check = (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const typed = code.trim();
    if (!typed) return;
    void run(async () => {
      const found = await api.lookupDeviceCode(typed);
      setRequest({ ...found, code: typed });
      setLabel(found.label);
    });
  };
  const reset = () => {
    setRequest(null);
    setCode("");
    setLabel("");
  };
  const approve = () =>
    void run(async () => {
      if (!request) return;
      const name = label.trim();
      await api.approveDeviceCode(request.code, name && name !== request.label ? name : undefined);
      setDone(`Approved. ${name || request.label} finishes signing in within a few seconds.`);
      reset();
      onApproved?.();
    });
  const deny = () =>
    void run(async () => {
      if (!request) return;
      await api.denyDeviceCode(request.code);
      setDone("Refused. That device is not signed in.");
      reset();
    });

  return (
    <section className="space-y-2 rounded-2xl border p-3" aria-label="Approve a device">
      <div className="space-y-1">
        <h4 className="text-sm font-medium">Approve a device</h4>
        <p className="text-xs text-muted-foreground">
          A device without a screen, such as a server running Rei Link, shows a code to sign in with. Approve only a
          code shown on a machine you are setting up now.
        </p>
      </div>
      {request ? (
        <div className="space-y-2">
          <p className="text-sm">
            <span className="font-medium">{request.label || "Unnamed device"}</span>
            <span className="text-muted-foreground">
              {" "}
              · {KIND_NAMES[request.kind] ?? request.kind} · asked {ago(request.createdAt)}
            </span>
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Input
              aria-label="Name for this device"
              className="max-w-xs"
              value={label}
              maxLength={60}
              onChange={(e) => setLabel(e.target.value)}
            />
            <Button size="sm" disabled={busy} onClick={approve}>
              Approve
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={deny}>
              Refuse
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={check} className="flex flex-wrap gap-1.5">
          <Input
            aria-label="Code shown on the device"
            className="max-w-40 font-mono uppercase tracking-wider"
            placeholder="XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
            value={code}
            maxLength={12}
            onChange={(e) => setCode(e.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy || code.trim() === ""}>
            Check code
          </Button>
        </form>
      )}
      {done && (
        <p role="status" className="text-xs text-muted-foreground">
          {done}
        </p>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
    </section>
  );
}
