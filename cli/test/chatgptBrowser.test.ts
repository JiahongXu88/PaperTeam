import {expect, it, vi} from "vitest";
import {EventEmitter} from "node:events";
import {spawn} from "node:child_process";
import {validAuthorizationLink,openAuthorization} from "../src/commands/chatgptBrowser.js";

vi.mock("node:child_process",()=>({spawn:vi.fn()}));
const base="http://127.0.0.1:3000";
const url="https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A4455%2Fauth%2Fcallback&state=fake";
it("only launches a local flow with official origin and loopback redirect",async()=>{
  expect(validAuthorizationLink(base,url)).toBe(true);
  for(const candidate of [url.replace(".com/",".com.invalid/"),url.replace("127.0.0.1","example.com"),url+"&redirect_uri=https://example.com"]) {
    expect(await openAuthorization(base,candidate)).toBe(false);
  }
  expect(await openAuthorization("https://example.com",url)).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
});
it("passes the whole link as one argument and falls back for a failed opener",async()=>{
  for(const code of [0,1]) {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
    const launched = openAuthorization(base,url);
    child.emit("exit",code);
    expect(await launched).toBe(code===0);
    expect(spawn).toHaveBeenCalledWith(expect.any(String),expect.arrayContaining([url]),expect.objectContaining({shell:false}));
  }
});
