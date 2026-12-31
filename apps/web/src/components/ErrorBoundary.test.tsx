import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { ErrorBoundary, PageError } from "./ErrorBoundary.tsx";

let broken = true;
function Page({ name }: { name: string }) {
  if (broken) throw new Error("bad data");
  return <p>{name}</p>;
}

beforeEach(() => {
  broken = true;
  // React reports the caught error on the console.
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const view = (name: string) => (
  <>
    <nav>Sidebar</nav>
    <ErrorBoundary resetKey={name} fallback={(retry) => <PageError onRetry={retry} />}>
      <Page name={name} />
    </ErrorBoundary>
  </>
);

describe("ErrorBoundary", () => {
  it("keeps the rest of the app and draws the page again on Try again", () => {
    render(view("Chat"));
    expect(screen.getByText("Sidebar")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Something went wrong while showing this page.");
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Chat")).toBeTruthy();
  });

  it("gives another page its own try", () => {
    const { rerender } = render(view("Chat"));
    broken = false;
    rerender(view("Library"));
    expect(screen.getByText("Library")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
