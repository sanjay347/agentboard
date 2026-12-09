// Who is signing in. Firebase Authentication runs the sign-in page's accounts
// (email and password, Google, Apple); this file checks the ID token that page
// sends, and nothing else on the server knows about Firebase. Once checked,
// the board issues its own session, so Firebase tokens never travel further.
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";

export interface Identity {
  /** Firebase's stable user id. */
  uid: string;
  email: string;
  name: string | null;
}

export interface FirebaseConfig {
  projectId: string;
  /** Public values the sign-in page needs (they are in every Firebase web app). */
  apiKey: string;
  authDomain: string;
  /** Sign-in methods switched on in the Firebase console, so the page shows only those. */
  providers: string[];
  /** Local development only: the Auth emulator's address, whose tokens are unsigned. */
  emulatorUrl?: string;
}

// Google's signing keys for Firebase ID tokens, cached and refreshed by jose.
const GOOGLE_KEYS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);

/**
 * Checks a Firebase ID token the way Firebase documents it: Google's signature,
 * this project as audience and issuer, a subject, and not expired. Returns
 * undefined for anything else, including an email that isn't verified yet.
 */
export async function verifyIdToken(token: string, config: FirebaseConfig): Promise<Identity | undefined> {
  let claims: Record<string, unknown>;
  try {
    if (config.emulatorUrl) {
      // The emulator signs nothing. Accepted only when the server was started
      // with an emulator address, which production never is.
      claims = decodeJwt(token);
      if (claims.iss !== `https://securetoken.google.com/${config.projectId}` || claims.aud !== config.projectId) return undefined;
      if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) return undefined;
    } else {
      ({ payload: claims } = await jwtVerify(token, GOOGLE_KEYS, {
        issuer: `https://securetoken.google.com/${config.projectId}`,
        audience: config.projectId,
        algorithms: ["RS256"],
      }));
    }
  } catch {
    return undefined;
  }
  const uid = typeof claims.sub === "string" ? claims.sub : "";
  const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
  // Someone could sign up with another person's address; until they prove they
  // own it, they don't get a board. Google and Apple addresses arrive verified.
  if (!uid || !email || claims.email_verified !== true) return undefined;
  return { uid, email, name: typeof claims.name === "string" && claims.name.trim() ? claims.name.trim().slice(0, 80) : null };
}

/** PKCE (RFC 7636, S256): the app proves it started the sign-in it is finishing. */
export async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
