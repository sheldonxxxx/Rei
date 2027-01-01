import { useState } from "react";
import { createRoot } from "react-dom/client";
import { filePreview } from "../../../packages/protocol/src/file-preview.ts";
import { NativeDocument } from "../../web/src/components/NativeDocument.tsx";
import "../../web/src/index.css";
import "./viewer.css";

// The app sends only PDF and Office files here. Images, audio, video, HTML and plain text open in native screens, so the
// renderer carries none of those branches (and none of their blob URLs or iframes). The app gives each file a name whose
// extension says what it is, and the list of extensions is the one the web preview uses.
const name = new URLSearchParams(location.search).get("name") || "document";
const { kind } = filePreview({ name, mediaType: "" });

function Preview({ bytes }: { bytes: ArrayBuffer }) {
  const [error, setError] = useState("");
  if (error) return <p role="alert">{error}</p>;
  if (kind === "pdf" || kind === "office")
    return <NativeDocument bytes={bytes} name={name} onError={setError} onLocation={() => {}} />;
  return <p>This format has no preview. Download the original from Versions.</p>;
}

const root = createRoot(document.getElementById("root")!);
if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.dataset.scheme = "dark";
fetch("/document-bytes")
  .then(async (response) => {
    if (!response.ok) throw new Error("Could not open this document.");
    root.render(<Preview bytes={await response.arrayBuffer()} />);
  })
  .catch(() => root.render(<p role="alert">Could not open this document.</p>));
