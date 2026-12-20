import { spawn } from "node:child_process";

export function validAuthorizationLink(baseUrl: string, raw: string): boolean {
  try {
    const backend = new URL(baseUrl);
    const url = new URL(raw);
    const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
    return ["127.0.0.1","localhost"].includes(backend.hostname) &&
      url.origin === "https://auth.openai.com" && !url.username && !url.password &&
      url.pathname === "/api/accounts/authorize" && !url.hash &&
      url.searchParams.getAll("redirect_uri").length === 1 &&
      callback.protocol === "http:" && callback.hostname === "127.0.0.1" &&
      !callback.username && !callback.password && !!callback.port &&
      callback.pathname === "/auth/callback" && !callback.search && !callback.hash;
  } catch { return false; }
}

// Never interpolate a URL into a shell command. OAuth parameters contain '&'.
export async function openAuthorization(baseUrl: string, raw: string): Promise<boolean> {
  if (!validAuthorizationLink(baseUrl,raw)) return false;
  const [command, args] = process.platform === "win32"
    ? ["rundll32.exe", ["url.dll,FileProtocolHandler",raw]] as const
    : process.platform === "darwin" ? ["open",[raw]] as const : ["xdg-open",[raw]] as const;
  return new Promise(resolve => {
    const child = spawn(command,args,{shell:false,windowsHide:true,stdio:"ignore"});
    const timer = setTimeout(() => { child.unref(); resolve(false); }, 4000);
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("exit", code => { clearTimeout(timer); resolve(code === 0); });
  });
}
