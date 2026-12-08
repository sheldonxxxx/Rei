import { type RenderOptions, render as rtlRender } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { TooltipProvider } from "@/components/primitives/tooltip.tsx";

export * from "@testing-library/react";

function TooltipTestWrapper({ children }: { children: ReactNode }) {
  return <TooltipProvider delayDuration={0}>{children}</TooltipProvider>;
}

/** Wraps rendered components in the shared TooltipProvider so tests do not need one per test file. */
export function render(ui: ReactElement, options: RenderOptions = {}) {
  const { wrapper: UserWrapper, ...rest } = options;
  const target = UserWrapper ? <UserWrapper>{ui}</UserWrapper> : ui;
  return rtlRender(target, { ...rest, wrapper: TooltipTestWrapper });
}
