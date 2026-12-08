import { useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import type { Api } from "../../api/client.ts";
import { describeError } from "../../api/client.ts";
import { DialogError } from "../dialogParts.tsx";
import { Modal } from "../Modal.tsx";

export type ForkAt = { messageId: string };

interface Props {
  api: Api;
  sessionId: string;
  at: ForkAt;
  onCancel: () => void;
  /** The new chat was made. */
  onForked: (sessionId: string) => void;
}

/** "Fork from here" in Full mode: a plain confirm, then forks. */
export function ForkDialog({ api, sessionId, at, onCancel, onForked }: Props) {
  const [busy, setBusy] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);

  async function fork() {
    setBusy(true);
    setForkError(null);
    try {
      const r = await api.forkSession(sessionId, at.messageId);
      onForked(r.session.id);
    } catch (e) {
      setForkError(describeError(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Fork from here"
      description="The original stays as it is."
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" disabled={busy} aria-busy={busy} onClick={() => void fork()}>
            {busy ? "Forking…" : "Fork into a new chat"}
          </Button>
        </>
      }
    >
      {forkError && <DialogError>{forkError}</DialogError>}
    </Modal>
  );
}
