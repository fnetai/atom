// OW4, OW11, OW13: captures `/welcome` and `/approve` fragment values BEFORE any network request
// or render, immediately removing them from the browser address via `history.replaceState`.

const WELCOME_STORAGE_KEY = "avioos.welcome";
const SIGN_IN_CHOICE_KEY = "avioos.signInWay";

let approveIdMemory: string | null = null;
let capturedRoute: "welcome" | "approve" | null = null;

/**
 * OW4: runs synchronously before render or `/api/v1/me` so the fragment never lingers in
 * `location.hash` and a welcome link survives reload inside this tab's `sessionStorage`.
 */
export function captureDoorFragment(): void {
  if (typeof window === "undefined") return;
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/welcome") {
    capturedRoute = "welcome";
    if (location.hash.length > 1) {
      const token = location.hash.slice(1);
      try {
        sessionStorage.setItem(WELCOME_STORAGE_KEY, token);
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      history.replaceState(history.state, "", "/welcome");
    }
    return;
  }
  if (path === "/approve") {
    capturedRoute = "approve";
    if (location.hash.length > 1) {
      approveIdMemory = location.hash.slice(1);
      history.replaceState(history.state, "", "/approve");
    }
  }
}

export function isDoorRoute(): "welcome" | "approve" | null {
  if (typeof window === "undefined") return capturedRoute;
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/welcome") return "welcome";
  if (path === "/approve") return "approve";
  return null;
}

export function getWelcomeToken(): string | null {
  try {
    return sessionStorage.getItem(WELCOME_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearWelcomeToken(): void {
  try {
    sessionStorage.removeItem(WELCOME_STORAGE_KEY);
  } catch {
    // Ignore.
  }
}

export function getApproveId(): string | null {
  return approveIdMemory;
}

export function clearApproveId(): void {
  approveIdMemory = null;
}

export type SignInChoice = "passkey" | "password";

export function getSignInChoice(): SignInChoice | null {
  try {
    const val = localStorage.getItem(SIGN_IN_CHOICE_KEY);
    return val === "passkey" || val === "password" ? val : null;
  } catch {
    return null;
  }
}

export function rememberSignInChoice(choice: SignInChoice): void {
  try {
    localStorage.setItem(SIGN_IN_CHOICE_KEY, choice);
  } catch {
    // Ignore.
  }
}
