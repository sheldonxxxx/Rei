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
