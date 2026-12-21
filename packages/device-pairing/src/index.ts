// How the Rei browser extension and a Rei Link pair once and then prove each other on every connection (docs/device-link.md,
// "Your browser"): the code format, the key derivation, the HMAC proofs, the sealed secret and the loopback wire. The
// extension and Rei Link for Linux (apps/link) import it; the Mac's Rei Link implements the same protocol in Swift
// (apps/macos/ReiLink/BrowserPairing.swift), and packages/protocol/fixtures/browser-pairing.json holds the vectors all
// three are checked against. WebCrypto only, so it runs in a browser extension and in Node alike.
export * from "./pairing.ts";
export * from "./wire.ts";
