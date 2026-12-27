/**
 * Address of the InfraStudio backend API.
 *
 * The backend was shut down on 2026-12-27 and there is no server at the moment. Set
 * VITE_EDGE_PROXY_BASE to a new one to bring the app back. Addresses of retired servers are
 * ignored: their IPs can be handed to other AWS customers, so the app must never call them.
 */
// ".invalid" is a reserved name that can never resolve.
const OFFLINE_BACKEND = "https://backend-offline.invalid";
const DEAD_BACKENDS = /lambda-url\.[a-z0-9-]+\.on\.aws|56-228-86-56\.nip\.io|13[.-]63[.-]78[.-]238/i;

const configured = (import.meta.env.VITE_EDGE_PROXY_BASE as string | undefined)?.trim().replace(/\/+$/, "");

export const BACKEND_BASE: string =
  configured && !DEAD_BACKENDS.test(configured) ? configured : OFFLINE_BACKEND;

export const BACKEND_OFFLINE = BACKEND_BASE === OFFLINE_BACKEND;
