import { ProxyAgent, fetch as proxyFetch } from "undici";

// Explicit per-provider routing. Never change the process-wide dispatcher or
// silently fall back to a direct connection after a proxy failure.
export function chatGPTTransport(proxy = process.env.PAPERTEAM_CHATGPT_PROXY): typeof fetch {
  if (!proxy) return (input, init) => globalThis.fetch(input, init);
  const match = /^http:\/\/(127\.0\.0\.1|localhost):([1-9]\d{0,4})\/?$/.exec(proxy);
  if (!match || Number(match[2]) > 65535)
    throw new Error("PAPERTEAM_CHATGPT_PROXY requires a loopback HTTP proxy without credentials");
  const dispatcher = new ProxyAgent(proxy);
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!["https://auth.openai.com", "https://api.openai.com"].includes(url.origin) ||
        url.username || url.password || input instanceof Request)
      throw new Error("Unexpected ChatGPT transport destination or request type");
    return proxyFetch(url.href, {
      ...init, redirect: "error", dispatcher,
    } as Parameters<typeof proxyFetch>[1]) as unknown as Promise<Response>;
  };
}
