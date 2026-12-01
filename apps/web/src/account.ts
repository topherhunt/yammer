import { createContext, useContext } from "react";

// The signed-in account's email, provided by AuthGate. Null where there is no
// account: the backend-less mock demo and tests that render the app with a store.
export const AccountContext = createContext<string | null>(null);

export function useAccountEmail(): string | null {
  return useContext(AccountContext);
}
