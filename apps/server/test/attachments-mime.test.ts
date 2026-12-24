import { downloadFilename } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { normalizeMediaType } from "../src/attachments/service.ts";

describe("attachment media types", () => {
  it("strips parameters and infers MIME from extension for browser octet-stream reports", () => {
    expect(normalizeMediaType("image/png; charset=binary", "photo.png")).toBe("image/png");
    expect(normalizeMediaType("Text/Plain ; charset=UTF-8", "notes.txt")).toBe("text/plain");
    expect(normalizeMediaType("application/octet-stream", "report.pdf")).toBe("application/pdf");
    expect(normalizeMediaType("application/octet-stream", "photo.JPG")).toBe("image/jpeg");
    expect(normalizeMediaType("", "sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(normalizeMediaType("application/octet-stream", "archive.unknown")).toBe("application/octet-stream");
    expect(normalizeMediaType("not a mime", "mystery.bin")).toBe("application/octet-stream");
  });

  it("does not treat an extensionless name or a prototype key as a known extension", () => {
    expect(normalizeMediaType("application/octet-stream", "pdf")).toBe("application/octet-stream");
    expect(normalizeMediaType("", "constructor")).toBe("application/octet-stream");
    expect(normalizeMediaType("", "toString")).toBe("application/octet-stream");
    expect(normalizeMediaType("", ".pdf")).toBe("application/octet-stream");
    expect(normalizeMediaType("application/octet-stream", "report.pdf.")).toBe("application/octet-stream");
  });
});

describe("download filenames", () => {
  it("appends a canonical extension when a display title lacks one", () => {
    expect(downloadFilename("Card Catalog 2026 (HTML)", "text/html")).toBe("Card Catalog 2026 (HTML).html");
    expect(downloadFilename("年度報告（PDF）", "application/pdf")).toBe("年度報告（PDF）.pdf");
    expect(downloadFilename("Overview Sheet", "image/png")).toBe("Overview Sheet.png");
    expect(downloadFilename("Photo", "image/jpeg; charset=binary")).toBe("Photo.jpg");
    expect(downloadFilename("Q1 Report v1.2", "application/pdf")).toBe("Q1 Report v1.2.pdf");
    expect(downloadFilename("Trailing...", "text/plain")).toBe("Trailing.txt");
    expect(downloadFilename(".env", "text/plain")).toBe(".env.txt");
  });

  it("preserves existing extensions and prefers fallbackName extension over mediaType", () => {
    expect(downloadFilename("report.pdf", "text/plain")).toBe("report.pdf");
    expect(downloadFilename("photo.JPG", "image/jpeg")).toBe("photo.JPG");
    expect(downloadFilename("archive.7z", "application/octet-stream")).toBe("archive.7z");
    expect(downloadFilename("Summary Page", "text/plain", "summary.html")).toBe("Summary Page.html");
    expect(downloadFilename("Overview", undefined, "overview.png")).toBe("Overview.png");
    expect(downloadFilename("mystery", "application/octet-stream")).toBe("mystery");
  });

  it("truncates overly long stems to keep the full name within 240 characters", () => {
    const result = downloadFilename("a".repeat(250), "text/html");
    expect(result.endsWith(".html")).toBe(true);
    expect(result.length).toBe(240);
  });
});
