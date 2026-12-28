import { legacyRouteShaped } from "./codec";
import { coiEnabled } from "./swstate";

export function withCorp(r: Response, pathname = "", skipCoi = false, dest = ""): Response {
  if (!r || (r.type !== "default" && r.type !== "cors")) return r;
  try {
    const h = new Headers(r.headers);
    h.set("cross-origin-resource-policy", "cross-origin");
    // Embedded frames and workers require COEP under a COI parent
    const embeddedNav = dest === "iframe" || dest === "frame" || dest === "worker" || dest === "sharedworker";
    if (coiEnabled() && !skipCoi && (embeddedNav || !legacyRouteShaped(pathname))) {
      h.set("cross-origin-embedder-policy", "credentialless");
      h.set("cross-origin-opener-policy", "same-origin");
    }
    return new Response(r.body, {
      status: r.status,
      statusText: r.statusText,
      headers: h,
    });
  } catch {
    return r;
  }
}
