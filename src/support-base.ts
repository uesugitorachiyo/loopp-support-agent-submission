// Empty preserves the standalone preview routes. Embedded installs use a
// literal same-origin path. Reject URL syntax, traversal and ambiguous paths.
export function supportBasePath(value: string | null | undefined): string {
    if (value == null || value === "" || value === "/") return "";
    if (value.length > 120 || !/^(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(value)) {
        throw new Error("Support base path must be a same-origin path such as /support.");
    }
    // These path families belong to the standalone compatibility surface.
    if (/^\/(?:api|agents)(?:\/|$)/.test(value)) throw new Error("Support base path is reserved.");
    return value;
}

export function supportRoute(request: Request, base: string): Request | null {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(base + "/api/") && !url.pathname.startsWith(base + "/agents/")) return null;
    if (!base) return request;
    url.pathname = url.pathname.slice(base.length);
    // Keep the origin, method, headers, body stream and WebSocket upgrade.
    return new Request(url, request);
}

export function supportCookieName(base: string): string {
    // Distinguish path-scoped deployments even when a legacy root cookie exists.
    return base ? "loopp-support-" + base.slice(1).replaceAll("/", ".") : "loopp";
}
