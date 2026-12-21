// The device credential (ADR 0011) this machine signed in with, in a private file: a headless machine has no keyring.
import { exposure, readJson, removeFile, writePrivateJson } from "./files.ts";

export interface Credential {
  origin: string;
  token: string;
  deviceId: string;
  /** The name it asked for; the server's own label arrives with the link's welcome. */
  label: string;
}

export function loadCredential(path: string): Credential | undefined {
  const raw = readJson(path) as Partial<Credential> | undefined;
  if (!raw || typeof raw.origin !== "string" || typeof raw.token !== "string" || typeof raw.deviceId !== "string")
    return undefined;
  return { origin: raw.origin, token: raw.token, deviceId: raw.deviceId, label: raw.label ?? "" };
}

export function saveCredential(path: string, credential: Credential): void {
  writePrivateJson(path, credential);
}

export function removeCredential(path: string): void {
  removeFile(path);
}

/** A sentence when the credential file is readable by others (the service refuses to use it then). */
export const credentialExposure = exposure;
