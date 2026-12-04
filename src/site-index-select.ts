/** "postgres://***@host:port/path" — diagnostics only, never credentials. */
export function redactDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // A parsed URL can still be useless (opaque path, empty host, wrong scheme);
    // echoing any part of it risks leaking credentials from the path.
    if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.host === "") {
      return "postgres://***";
    }
    const credentials = parsed.username || parsed.password ? "***@" : "";
    // A pathname is only safe when it cannot carry userinfo-shaped text.
    const path = /@|%40/i.test(parsed.pathname) ? "" : parsed.pathname;
    return `${parsed.protocol}//${credentials}${parsed.host}${path}`;
  } catch {
    return "postgres://***";
  }
}
