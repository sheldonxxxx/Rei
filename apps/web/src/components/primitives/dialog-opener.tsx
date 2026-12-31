import * as React from "react";

/** What had focus, or for a menu item (gone once its menu closes) the button that opened the menu. */
function currentOpener(): HTMLElement | null {
  let element = document.activeElement;
  for (let menu = element?.closest('[role="menu"]'); menu; menu = element?.closest('[role="menu"]')) {
    const trigger = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
    if (!trigger || trigger === element) break;
    element = trigger;
  }
  return element instanceof HTMLElement ? element : null;
}

/**
 * Put inside a dialog's content, which is drawn each time the dialog opens: notes what opened it, before focus moves
 * into the dialog. A dialog can stay mounted closed for as long as its page is open, so the mount says nothing.
 */
export function RememberOpener({ into }: { into: React.RefObject<HTMLElement | null> }) {
  React.useState(() => {
    into.current = currentOpener();
  });
  return null;
}
