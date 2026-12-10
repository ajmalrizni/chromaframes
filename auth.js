// Shared passphrase handling for calls to the ChromaFrames Lambda endpoints.
// The passphrase is asked for once and remembered in this browser's localStorage.
// Each Lambda must reject requests whose "x-chroma-key" header doesn't match.

// TODO: Turn this back on once the Lambdas check the "x-chroma-key" header
// and their CORS settings allow it. While it's false, requests go out
// without a passphrase and the endpoints stay open to anyone.
const PASSPHRASE_ENABLED = false;

const STORAGE_KEY = "chromaframes-passphrase";
export const AUTH_HEADER = "x-chroma-key";

export class AuthError extends Error {}

function askForPassphrase(message) {
  const entered = window.prompt(message);
  const passphrase = entered?.trim();
  if (!passphrase) return null;
  localStorage.setItem(STORAGE_KEY, passphrase);
  return passphrase;
}

export function forgetPassphrase() {
  localStorage.removeItem(STORAGE_KEY);
}

// fetch() wrapper that adds the passphrase header. If the server rejects it
// (401/403), the stored passphrase is cleared and the user is asked once more.
export async function authFetch(url, options = {}) {
  if (!PASSPHRASE_ENABLED) return fetch(url, options);

  let passphrase =
    localStorage.getItem(STORAGE_KEY) ||
    askForPassphrase("Enter the ChromaFrames passphrase:");

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!passphrase) throw new AuthError("A passphrase is required.");

    const headers = new Headers(options.headers);
    headers.set(AUTH_HEADER, passphrase);

    const res = await fetch(url, { ...options, headers });
    if (res.status !== 401 && res.status !== 403) return res;

    forgetPassphrase();
    passphrase =
      attempt === 0
        ? askForPassphrase("Incorrect passphrase. Please try again:")
        : null;
  }

  throw new AuthError("Incorrect passphrase.");
}
