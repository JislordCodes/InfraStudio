/**
 * Address of the InfraStudio backend API.
 *
 * It runs on the build box behind HTTPS. VITE_EDGE_PROXY_BASE can override it for local testing.
 * Addresses of retired servers are ignored: their IPs can be handed to other AWS customers, so the
 * app must never call them.
 */
const DEFAULT_BACKEND = "https://13-51-135-226.nip.io";
const DEAD_BACKENDS = /lambda-url\.[a-z0-9-]+\.on\.aws|56-228-86-56\.nip\.io|13[.-]63[.-]78[.-]238/i;

const configured = (import.meta.env.VITE_EDGE_PROXY_BASE as string | undefined)?.trim().replace(/\/+$/, "");

export const BACKEND_BASE: string =
  configured && !DEAD_BACKENDS.test(configured) ? configured : DEFAULT_BACKEND;
