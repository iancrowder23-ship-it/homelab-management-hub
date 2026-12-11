// Monitor messages come straight from Python ("gaierror: [Errno -2] Name or service not known").
// friendlyMessage() turns the common ones into plain language; the raw text stays in a tooltip.

/** The host part of a monitor target: "db:5432" → "db", "https://a.lan/x" → "a.lan". */
export function targetHost(target?: string | null): string | null {
  if (!target) return null;
  try {
    if (/^[a-z]+:\/\//i.test(target)) return new URL(target).hostname;
  } catch {
    /* not a URL */
  }
  return target.replace(/^\[|\](:\d+)?$/g, "").replace(/:\d+$/, "") || null;
}

const RULES: { test: RegExp; say: (host: string | null) => string }[] = [
  {
    test: /Name or service not known|nodename nor servname|getaddrinfo failed|No address associated|Temporary failure in name resolution|gaierror/i,
    say: (h) => `Can't find ${h ?? "the host"}: the name doesn't resolve in DNS`,
  },
  {
    test: /Connection refused|ECONNREFUSED|Errno 111/i,
    say: (h) => `${h ?? "The host"} refused the connection: nothing is listening on that port`,
  },
  {
    test: /No route to host|Network is unreachable|Host is unreachable|Errno 113|Errno 101/i,
    say: (h) => `Can't reach ${h ?? "the host"} on the network`,
  },
  {
    test: /timed out|TimeoutError|ReadTimeout|ConnectTimeout|PoolTimeout/i,
    say: (h) => `No answer from ${h ?? "the host"} in time (timed out)`,
  },
  {
    test: /Connection reset|ECONNRESET|Errno 104|RemoteProtocolError|Server disconnected/i,
    say: (h) => `${h ?? "The host"} dropped the connection`,
  },
  { test: /certificate has expired/i, say: () => "The TLS certificate has expired" },
  { test: /self[- ]signed certificate/i, say: () => "The TLS certificate is self-signed and not trusted" },
  { test: /CERTIFICATE_VERIFY_FAILED|certificate verify failed|hostname mismatch/i, say: () => "The TLS certificate isn't trusted" },
  { test: /SSL|TLS/i, say: (h) => `Couldn't set up a secure connection to ${h ?? "the host"}` },
];

/** A plain-language version of a monitor message, or the message itself when no rule fits. */
export function friendlyMessage(message: string | null | undefined, target?: string | null): string {
  if (!message) return "";
  const host = targetHost(target);
  for (const r of RULES) if (r.test.test(message)) return r.say(host);
  // Otherwise at least drop the Python exception prefix: "OSError: [Errno 22] Invalid" → "Invalid".
  return message.replace(/^[A-Za-z_.]*(Error|Exception):\s*/, "").replace(/^\[Errno -?\d+\]\s*/, "");
}
