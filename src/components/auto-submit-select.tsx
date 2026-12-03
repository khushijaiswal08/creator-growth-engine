"use client";

import { useRef } from "react";
import { NativeSelect } from "@/components/native-select";

/** Keys that change a closed select's value one step at a time (Chrome and Edge on Windows). */
const STEP_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

/**
 * A select that submits its form the moment a choice is made, so a filter needs no button.
 *
 * A choice made with the mouse (or picked from the open list) sends at once. Stepping through a closed select
 * with the arrow keys or by typing does not, or the page would reload on the first key press and lose the
 * focus: the choice is sent on Enter, or when the focus leaves the select.
 */
export function AutoSubmitSelect({ onKeyDown, onKeyUp, onBlur, ...props }: React.ComponentProps<"select">) {
  // True between a stepping key's keydown and keyup: the change that key makes is not sent yet.
  const stepping = useRef(false);
  // A keyboard change waiting for Enter or for the focus to leave.
  const waiting = useRef(false);

  const send = (select: HTMLSelectElement) => {
    waiting.current = false;
    select.form?.requestSubmit();
  };

  return (
    <NativeSelect
      {...props}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === "Enter") {
          if (waiting.current) {
            event.preventDefault();
            send(event.currentTarget);
          }
          return;
        }
        // Alt+Down opens the list without changing anything; a pick from the open list sends at once.
        if (!event.altKey && !event.ctrlKey && !event.metaKey && (STEP_KEYS.has(event.key) || event.key.length === 1)) stepping.current = true;
      }}
      onKeyUp={(event) => {
        onKeyUp?.(event);
        stepping.current = false;
      }}
      onChange={(event) => {
        if (stepping.current) {
          waiting.current = true;
          return;
        }
        send(event.currentTarget);
      }}
      onBlur={(event) => {
        onBlur?.(event);
        if (waiting.current) send(event.currentTarget);
      }}
    />
  );
}
