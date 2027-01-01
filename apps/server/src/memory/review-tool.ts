import { StringEnum, type Tool } from "@earendil-works/pi-ai";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";

/** The one way a memory review writes: a whole batch, or nothing. */
export const UPDATE_MEMORY_TOOL: Tool = {
  name: "update_memory",
  description:
    "Atomically apply a complete memory batch using only provided first-party source IDs. An empty changes array is a safe no-op.",
  parameters: obj({
    changes: arr(
      obj({
        op: StringEnum(["add", "replace", "remove", "confirm"]),
        doc: StringEnum(["profile", "agent"]),
        id: opt(str()),
        text: opt(str()),
        sourceMessageId: str(),
      }),
      { maxItems: 32 },
    ),
  }),
};
