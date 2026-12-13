import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EmbeddingBanner, EmbeddingStatus } from "./EmbeddingHealth.tsx";

afterEach(cleanup);
const failing = { since: Date.now(), failures: 3, error: "The embedding provider timed out after 30 s." };

describe("embedding health", () => {
  it("warns across the app from the second failure", () => {
    const { rerender, container } = render(<EmbeddingBanner failing={{ ...failing, failures: 1 }} />);
    expect(container.textContent).toBe("");
    rerender(<EmbeddingBanner failing={failing} />);
    expect(screen.getByRole("status").textContent).toContain("timed out after 30 s. Keyword search still works.");
    expect(screen.getByRole("link", { name: "Details" }).getAttribute("href")).toBe("/settings/memory");
  });

  it("gives the whole account on the Memory page", () => {
    render(<EmbeddingStatus failing={failing} />);
    const text = screen.getByRole("status").textContent;
    expect(text).toContain("Meaning search is failing");
    expect(text).toContain("3 failed calls");
    expect(text).toContain("keyword search still works");
  });
});
