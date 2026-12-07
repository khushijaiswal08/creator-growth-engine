"use client";

import { useActionState } from "react";
import { disconnectInstagramAction } from "@/actions/meta-connection";
import { FormError } from "@/components/form-error";
import { SubmitButton } from "@/components/submit-button";

/** Admin › Connected services: the Disconnect button for the Facebook Login connection. */
export function DisconnectInstagramButton() {
  const [state, action] = useActionState(disconnectInstagramAction, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <SubmitButton variant="outline" size="sm" pendingLabel="Disconnecting...">
        Disconnect
      </SubmitButton>
      <FormError state={state} />
      {state?.message ? (
        <p role="status" className="text-sm text-muted-foreground">
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
