import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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
    const id = await new SignJWT({ nonce: params.get("nonce") })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience("test-client")
      .setExpirationTime("5m")
      .setSubject("test")
      .sign(privateKey);
    const model = pi.getModels("openai")[0]!;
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
          expect(String(init.body)).toContain("token=fixture-renewed");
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
      models: [model.id],
      problem: undefined,
    });
    expect(pi.getModel("paperteam-chatgpt", model.id)?.baseUrl).toBe(
      "https://api.openai.com/v1",
    );
    await pi.getAuth("paperteam-chatgpt",{minOAuthValidityMs:7200000});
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
    expect((await plan.action("logout")).connected).toBe(false);
    expect(revoked).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
