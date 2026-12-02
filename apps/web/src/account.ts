import { createContext, useContext } from "react";

/** The signed-in account. A password account's name is its email. */
export interface Account {
  email: string;
  name: string;
}

// Provided by AuthGate. Null where there is no account: the backend-less mock demo
// and tests that render the app with a store.
export const AccountContext = createContext<Account | null>(null);

export function useAccount(): Account | null {
  return useContext(AccountContext);
}
