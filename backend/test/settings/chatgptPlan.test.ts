vi.hoisted(() => { vi.stubEnv("PAPERTEAM_CHATGPT_PROXY", undefined); });
import { createServer } from "node:http";
import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { chatGPTTransport } from "../../src/settings/chatGPTTransport.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ChatGPTPlan,
  callbackParams,
  validateGrant,
} from "../../src/settings/ChatGPTPlan.js";

it("rejects account substitution and identity-only grants", () => {
  expect(() =>
    callbackParams(new URLSearchParams("code=a&state=b&client_id=c"), "b", "d"),
  ).toThrow();
  expect(() =>
    validateGrant({
      access_token: "test",
      refresh_token: "test",
      expires_in: 3600,
      scope: "openid",
    }),
  ).toThrow();
});

it("isolates subscription from OpenAI API key, checks signed ID, discovers models, revokes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-plan-"));
  const localFetch = globalThis.fetch;
  try {
    const pi = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
    });
    const plan = await ChatGPTPlan.create(pi, dir);
    const start = await plan.action("login");
    if (!("url" in start) || !start.url) throw new Error("Missing URL");
    const params = new URL(start.url).searchParams;
    const issuer = "https://auth.openai.com";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    let id = await new SignJWT({ nonce: params.get("nonce") })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience("test-client")
      .setExpirationTime("5m")
      .setSubject("test")
      .sign(privateKey);
    const model = pi.getModel("openai", "gpt-6.1-sol")!;
    expect(model.thinkingLevelMap?.off).toBeNull();
    let refreshed = false;
    let limited = false;
    let revoked = false;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("openid-configuration"))
          return Response.json({
            issuer,
            jwks_uri: issuer + "/keys",
            revocation_endpoint: issuer + "/revoke",
          });
        if (path === "/keys")
          return Response.json({ keys: [await exportJWK(publicKey)] });
        if(path.endsWith("/token") && String(init.body).includes("grant_type=refresh_token")){
          expect(String(init.body)).toContain("client_id=test-client");
          refreshed=true;
          return Response.json({access_token:"fixture-rotated",refresh_token:"fixture-renewed",expires_in:86400});
        }
        if (path.endsWith("/token"))
          return Response.json({
            access_token: "fixture-access",
            refresh_token: "fixture-refresh",
            expires_in: 3600,
            id_token: id,
            scope: "openid resource.invoke chatgpt.tokens.use.direct",
          });
        if (path === "/v1/models") {
          expect(new Headers(init.headers).get("authorization")).toBe(
            refreshed ? "Bearer fixture-rotated" : "Bearer fixture-access",
          );
          if(limited) return new Response("",{status:429});
          return Response.json({
            models: [
              { slug: model.id, visibility: "list" },
              { slug: "gpt-6.3-astra", visibility: "list" },
              { slug:"future-sol", visibility:"list", context_window:120000, input_modalities:["text","image"],
                supported_reasoning_levels:[{effort:"medium"},{effort:"high"}] },
              { slug: "future-unlisted-in-pi", visibility: "list" },
              { slug: "hidden", visibility: "hide" },
            ],
          });
        }
        if (path === "/v1/responses") {
          const payload = JSON.parse(String(init.body));
          expect(payload).toMatchObject({
            store: false,
            stream: true,
            tools: [{ name: "lookup" }],
          });
          expect(payload.reasoning?.effort).not.toBe("none");
          expect(payload.max_output_tokens).toBeUndefined();
          expect(payload.temperature).toBeUndefined();
          const item = {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "lookup",
            arguments: "{}",
          };
          const events = [
            {
              type: "response.output_item.added",
              item: { ...item, arguments: "" },
              output_index: 0,
            },
            { type: "response.output_item.done", item, output_index: 0 },
            {
              type: "response.completed",
              response: { id: "resp_1", status: "completed", output: [item] },
            },
          ];
          return new Response(
            events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (path === "/revoke") {
          expect(String(init.body)).toContain(refreshed ? "token=fixture-renewed" : "token=fixture-refresh");
          revoked = true;
          return new Response("");
        }
        throw new Error("Unexpected request");
      },
    );
    const callback = new URL(params.get("redirect_uri")!);
    callback.search = new URLSearchParams({
      state: params.get("state")!,
      client_id: "test-client",
      code: "fake",
    }).toString();
    await localFetch(callback);
    await vi.waitFor(
      async () => expect((await plan.action("status")).busy).toBe(false),
      { timeout: 5000 },
    );
    expect(await plan.action("status")).toMatchObject({
      connected: true,
      models: [model.id, "gpt-6.3-astra", "future-sol"], liveModels:["future-sol"],
      accountModelCount: 4,
      unavailable: [{id:"future-unlisted-in-pi",reason:"CAPABILITIES_INCOMPLETE"}],
      problem: undefined,
    });
    expect(pi.getModel("paperteam-chatgpt","future-sol")).toMatchObject({
      contextWindow:120000, maxTokens:30000, input:["text","image"],
      thinkingLevelMap:{off:null,medium:"medium",high:"high"},
    });
    expect(pi.getModel("paperteam-chatgpt", model.id)?.baseUrl).toBe(
      "https://api.openai.com/v1",
    );
    const restarted = await ModelRuntime.create({
      authPath: join(dir,"auth.json"), modelsPath: join(dir,"models.json"),
    });
    const restored = await ChatGPTPlan.create(restarted,dir);
    expect(await restored.action("status")).toMatchObject({
      connected:true,accountModelCount:4,liveModels:["future-sol"],
    });
    await restarted.getAuth("paperteam-chatgpt",{minOAuthValidityMs:7200000});
    expect(refreshed).toBe(true);
    limited=true;
    expect(await plan.action("models")).toMatchObject({problem:"USAGE_LIMIT",connected:true});
    limited=false;
    expect(await plan.action("models")).toMatchObject({problem:undefined});
    const reply = await pi.completeSimple(
      pi.getModel("paperteam-chatgpt", model.id)!,
      {
        messages: [
          { role: "user", content: "use lookup", timestamp: Date.now() },
        ],
        tools: [
          {
            name: "lookup",
            description: "synthetic lookup",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      { maxTokens: 100, temperature: 0 },
    );
    expect(reply.stopReason, reply.errorMessage).toBe("toolUse");
    expect(reply.content).toMatchObject([{ type: "toolCall", name: "lookup" }]);
    const switchStart = await plan.action("switch");
    expect(revoked).toBe(true);
    expect(switchStart).toMatchObject({connected:false, models:[], busy:true});
    const next = new URL(switchStart.url!).searchParams;
    expect(next.get("client_id")).toBe("dynamic_agent_client");
    expect(next.get("ext_agent_host_id")).toBe(params.get("ext_agent_host_id"));
    id = await new SignJWT({nonce:next.get("nonce")}).setProtectedHeader({alg:"RS256"})
      .setIssuer(issuer).setAudience("other-client").setExpirationTime("5m").setSubject("other").sign(privateKey);
    refreshed=false;
    const other = new URL(next.get("redirect_uri")!);
    other.search = new URLSearchParams({state:next.get("state")!,client_id:"other-client",code:"fake"}).toString();
    await localFetch(other);
    await vi.waitFor(async () => expect(await plan.action("status")).toMatchObject({
      connected:true, busy:false, problem:undefined,
    }));
    const dynamicReply = await pi.completeSimple(pi.getModel("paperteam-chatgpt","future-sol")!, {
      messages:[{role:"user",content:"use lookup",timestamp:Date.now()}],
      tools:[{name:"lookup",description:"synthetic",parameters:{type:"object",properties:{}}}],
    });
    expect(dynamicReply.stopReason).toBe("toolUse");
    expect((await plan.action("logout")).connected).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);


it("allows only explicit loopback proxies and official destinations", async () => {
  expect(() => chatGPTTransport("http://example.org:80")).toThrow();
  expect(() => chatGPTTransport("http://a:b@127.0.0.1:80")).toThrow();
  const transport = chatGPTTransport("http://127.0.0.1:12345");
  await expect(transport("https://api.openai.com.example.org")).rejects.toThrow();
  await expect(transport("http://api.openai.com")).rejects.toThrow();
});

it("diagnoses public metadata and token failures without leaking response bodies or changing login status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-diagnose-"));
  const localFetch = globalThis.fetch;
  try {
    const pi = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
    });
    const plan = await ChatGPTPlan.create(pi, dir);
    const blocked = () => new Response("private detail", {status:403});
    vi.stubGlobal("fetch", async () => blocked());
    expect(await plan.check()).toEqual({reachable:false,problem:"DISCOVERY_HTTP_403"});
    const login = await plan.action("login");
    if (!("url" in login) || !login.url) throw new Error("Missing URL");
    const params = new URL(login.url).searchParams;
    const callback = new URL(params.get("redirect_uri")!);
    callback.search = new URLSearchParams({state:params.get("state")!,client_id:"test-client",code:"fake"}).toString();
    await localFetch(callback);
    await vi.waitFor(async () => expect(await plan.action("status")).toMatchObject({
      busy:false,connected:false,problem:"TOKEN_HTTP_403",
    }));
    const issuer="https://auth.openai.com";
    vi.stubGlobal("fetch", async (url:string) => url.endsWith("/keys") ? blocked() :
      Response.json({issuer,jwks_uri:issuer+"/keys"}));
    expect(await plan.check()).toEqual({reachable:false,problem:"JWKS_HTTP_403"});
    expect(await plan.action("status")).toMatchObject({problem:"TOKEN_HTTP_403"});
  } finally {
    vi.unstubAllGlobals();
    await rm(dir,{recursive:true,force:true});
  }
});


it("uses a scoped CONNECT tunnel for auth and Responses without direct fallback", async () => {
  const targets: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    targets.push(req.url!);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("no proxy");
    const transport = chatGPTTransport("http://127.0.0.1:" + address.port);
    for (const host of ["auth.openai.com", "api.openai.com"]) {
      await expect(transport("https://" + host + "/", {signal:AbortSignal.timeout(1500)})).rejects.toThrow();
    }
    expect(targets).toEqual(["auth.openai.com:443","api.openai.com:443"]);
  } finally {
    proxy.close();
  }
});
