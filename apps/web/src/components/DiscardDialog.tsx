import { Button } from "@/components/primitives/button.tsx";
import { CompactModal } from "./Modal.tsx";

/** Asks before unsaved edits are lost. The safe choice, staying, has the focus. */
export function DiscardDialog({
  open,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <CompactModal
      open={open}
      alert
      showClose={false}
      title="Discard unsaved changes?"
      description="These edits haven't been saved and will be lost if you leave now."
      onClose={onKeep}
      footer={
        <>
          <Button type="button" variant="outline" autoFocus onClick={onKeep}>
            Keep editing
          </Button>
          <Button type="button" variant="destructive" onClick={onDiscard}>
            Discard
          </Button>
        </>
      }
    />
  );
}
