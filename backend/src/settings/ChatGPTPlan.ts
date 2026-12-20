import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { liveCapabilities, readListedModel, type ListedModel } from "./chatGPTCatalog.js";
import { chatGPTTransport } from "./chatGPTTransport.js";
import { customFetch, createRemoteJWKSet, jwtVerify } from "jose";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { writeJsonAtomic } from "../util/atomic.js";

const provider = "paperteam-chatgpt";
const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const direct = "chatgpt.tokens.use.direct";
const random = () => randomBytes(32).toString("base64url");
type Profile = {
  host: string;
  client?: string;
  subject?: string;
  models: ListedModel[];
};

const transport = chatGPTTransport();
class PlanFailure extends Error {}
async function request(stage: string, url: string, init: RequestInit = {}) {
  const response = await transport(url, {
    ...init,
    redirect: "error",
    signal: init.signal ?? AbortSignal.timeout(15000),
  }).catch(() => { throw new PlanFailure(stage + "_NETWORK_ERROR"); });
  if (!response.ok)
    throw new PlanFailure(
      response.status === 429 ? "USAGE_LIMIT" : stage + "_HTTP_" + response.status,
    );
  return response;
}
async function endpoint(key: "jwks_uri" | "revocation_endpoint") {
  const discovery = (await (
    await request("DISCOVERY", issuer + "/.well-known/openid-configuration")
  ).json()) as Record<string, string>;
  const url = new URL(discovery[key]!);
  if (url.origin !== issuer || discovery.issuer !== issuer)
    throw new PlanFailure("DISCOVERY_INVALID");
  return url;
}
function grant(form: Record<string, string>) {
  return request("TOKEN", issuer + "/api/accounts/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ ...form, resource }),
  }).then((r) => r.json() as Promise<Record<string, unknown>>);
}
export function validateGrant(
  token: Record<string, unknown>,
  previous?: OAuthCredentials,
): OAuthCredentials {
  const refresh = token.refresh_token ?? previous?.refresh;
  const scopes = token.scope ?? previous?.scopes;
  if (
    typeof scopes !== "string" ||
    !scopes.split(/\s+/).includes(direct) ||
    !scopes.split(/\s+/).includes("resource.invoke") ||
    typeof token.access_token !== "string" ||
    !token.access_token ||
    typeof refresh !== "string" ||
    !refresh ||
    typeof token.expires_in !== "number" ||
    token.expires_in <= 0
  )
    throw new Error("PLAN_PERMISSION_REQUIRED");
  return {
    access: token.access_token,
    refresh,
    expires: Date.now() + token.expires_in * 1000,
    scopes,
  };
}

export function callbackParams(
  params: URLSearchParams,
  state: string,
  saved?: string,
) {
  const client = params.get("client_id") ?? saved;
  const code = params.get("code");
  if (
    params.get("state") !== state ||
    (params.has("iss") && params.get("iss") !== issuer) ||
    params.has("error") ||
    !code ||
    !client ||
    client === "dynamic_agent_client" ||
    (saved && saved !== client)
  )
    throw new PlanFailure(params.get("error") === "access_denied" ? "CONSENT_DENIED" : "INVALID_CALLBACK");
  return { client, code };
}

export class ChatGPTPlan {
  private busy = false;
  private problem?: string;
  private constructor(
    private pi: ModelRuntime,
    private dir: string,
    private profile: Profile,
  ) {}
  static async create(pi: ModelRuntime, dir: string) {
    if (pi.getProvider(provider))
      throw new Error("Reserved PaperTeam provider already configured");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "chatgpt-profile.json");
    const profile: Profile = await readFile(file, "utf8").then(
      (s) => JSON.parse(s),
      async (e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        const first = { host: "urn:uuid:" + randomUUID(), models: [] };
        await writeJsonAtomic(file, first);
        return first;
      },
    );
    // Pi resolves OAuth only after provider registration. Never erase bindings
    // based on the startup snapshot. Only explicit logout/switch may clear them.
    const service = new ChatGPTPlan(pi, dir, profile);
    service.register();
    return service;
  }
  private save() {
    return writeJsonAtomic(
      join(this.dir, "chatgpt-profile.json"),
      this.profile,
    );
  }
  private register() {
    this.pi.registerProvider(provider, {
      name: "ChatGPT plan · OpenAI",
      baseUrl: resource,
      api: "openai-responses",
      // Pi enables plan-specific request filtering only on its OpenAI transport.
      streamSimple: (model, context, options) => {
        if (!options?.apiKey || !this.pi.isUsingOAuth(provider))
          throw new Error("SIGN_IN_REQUIRED");
        return openAIResponsesApi().streamSimple(
          { ...model, provider: "openai", baseUrl: resource },
          context,
          { ...options, fetch: transport, maxRetries: 0 },
        );
      },
      models: this.profile.models.flatMap((entry) => {
        const {id,name} = entry;
        if (entry.restricted) return [];
        const m = this.pi.getModel("openai", id) ?? liveCapabilities(entry);
        return m
          ? [
              {
                id,
                name,
                api: "openai-responses" as const,
                input: m.input,
                reasoning: m.reasoning,
                ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
                cost: m.cost,
                contextWindow: m.contextWindow,
                maxTokens: m.maxTokens,
              },
            ]
          : [];
      }),
      oauth: {
        name: "PaperTeam",
        isSubscription: true,
        login: async (cb) => this.authorize((url) => cb.onAuth({ url })),
        refreshToken: async (old) => {
          if (!this.profile.client) throw new Error("SIGN_IN_REQUIRED");
          return validateGrant(
            await grant({
              grant_type: "refresh_token",
              client_id: this.profile.client,
              refresh_token: old.refresh,
            }),
            old,
          );
        },
        getApiKey: (c) => c.access,
      },
    });
  }
  private async authorize(show: (url: string) => void) {
    const state = random(),
      nonce = random(),
      verifier = random();
    const callback = Promise.withResolvers<{ code: string; client: string }>();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (
        url.pathname !== "/auth/callback" ||
        url.searchParams.get("state") !== state
      ) {
        res.writeHead(400).end("Invalid callback");
        return;
      }
      try {
        callback.resolve(
          callbackParams(url.searchParams, state, this.profile.client),
        );
      } catch (e) {
        callback.reject(e);
      }
      res.end("Return to PaperTeam to check sign-in status.");
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const timer = setTimeout(
      () => callback.reject(new PlanFailure("CALLBACK_TIMEOUT")),
      180000,
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("LOOPBACK");
      const redirect_uri =
        "http://127.0.0.1:" + address.port + "/auth/callback";
      const params = new URLSearchParams({
        client_id: this.profile.client ?? "dynamic_agent_client",
        ...(!this.profile.client ? { agent_name_hint: "PaperTeam" } : {}),
        ext_agent_host_id: this.profile.host,
        response_type: "code",
        redirect_uri,
        resource,
        scope: "openid profile email offline_access resource.invoke " + direct,
        state,
        nonce,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      });
      show(issuer + "/api/accounts/authorize?" + params);
      const { code, client } = await callback.promise;
      const token = await grant({
        grant_type: "authorization_code",
        code,
        client_id: client,
        code_verifier: verifier,
        redirect_uri,
      });
      if (typeof token.id_token !== "string") throw new PlanFailure("IDENTITY_INVALID");
      const { payload } = await jwtVerify(
        token.id_token,
        createRemoteJWKSet(await endpoint("jwks_uri"), {
          [customFetch]: (url, init) => request("JWKS", String(url), init),
        }),
        {
          issuer,
          audience: client,
          requiredClaims: ["exp", "sub", "nonce"],
          algorithms: ["RS256"],
        },
      ).catch((error: unknown) => {
        if (error instanceof PlanFailure) throw error;
        throw new PlanFailure("IDENTITY_INVALID");
      });
      if (
        !payload.sub ||
        payload.nonce !== nonce ||
        (this.profile.subject && payload.sub !== this.profile.subject)
      )
        throw new PlanFailure("IDENTITY_INVALID");
      const credentials = validateGrant(token);
      this.profile.client = client;
      this.profile.subject = payload.sub;
      await this.save();
      return credentials;
    } finally {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    }
  }
  private async discover() {
    const key = (await this.pi.getAuth(provider))?.auth.apiKey;
    if (!key || !this.pi.isUsingOAuth(provider))
      throw new Error("SIGN_IN_REQUIRED");
    const body = (await (
      await request("MODELS", resource + "/models", {
        headers: { Authorization: "Bearer " + key },
      })
    ).json()) as {
      models: Record<string,unknown>[];
    };
    this.profile.models = body.models.flatMap(readListedModel);
    await this.save();
    this.register();
  }
  private status() {
    const models = this.pi.getModels(provider).map((m) => m.id);
    const available = new Set(models);
    const unavailable = this.profile.models
      .filter(({id}) => !available.has(id))
      .map(({id, name, restricted}) => ({
        id, name, reason: restricted ? "RESTRICTED" : "CAPABILITIES_INCOMPLETE",
        message: restricted ? "该模型仅限指定的 OpenAI 环境使用。" : "暂缺兼容的上下文、输入或推理配置。请刷新可用模型，仍不可用时请检查 PaperTeam 更新。",
      }));
    return {
      connected: this.pi.isUsingOAuth(provider),
      busy: this.busy,
      problem: this.problem,
      liveModels: models.filter(id => !this.pi.getModel("openai", id)),
      models, unavailable, accountModelCount: this.profile.models.length,
      usage: "https://chatgpt.com/settings/usage",
    };
  }
  async check() {
    try {
      const url = await endpoint("jwks_uri");
      const data = await (await request("JWKS", url.href)).json() as {keys?: {kty?: string}[]};
      if (!Array.isArray(data.keys) || !data.keys.some(k => k.kty === "RSA"))
        throw new PlanFailure("JWKS_INVALID");
      return { reachable: true };
    } catch (error) {
      return { reachable: false, problem: error instanceof PlanFailure ? error.message : "DISCOVERY_INVALID" };
    }
  }
  async action(op: string): Promise<ReturnType<ChatGPTPlan["status"]> & {url?: string | undefined}> {
    if (op === "status") return this.status();
    if (this.busy) return {...this.status(),problem:"LOGIN_OR_ACCOUNT_OPERATION_PENDING"};
    if (op === "switch") {
      // Explicitly end the old session before requesting a new registration.
      const previous = await this.action("logout");
      if (previous.problem || previous.connected) return previous;
      return this.action("login");
    }
    this.busy = true;
    this.problem = undefined;
    if (op === "login") {
      const ready = Promise.withResolvers<string | undefined>();
      void this.pi
        .login(provider, "oauth", {
          notify: (event) => {
            if (event.type === "auth_url") ready.resolve(event.url);
          },
          prompt: async () => {
            throw new Error("UNSUPPORTED");
          },
        })
        .then(() => this.discover())
        .catch((e) => this.failure(e))
        .finally(() => {
          this.busy = false;
          ready.resolve(undefined);
        });
      const url = await ready.promise;
      return { ...this.status(), url };
    }
    try {
      if (op === "models") await this.discover();
      if (op === "logout") {
        try {
          if (this.pi.isUsingOAuth(provider)) {
            const saved = JSON.parse(
              await readFile(join(this.dir, "auth.json"), "utf8"),
            )[provider];
            if (!saved?.refresh || !this.profile.client) throw new Error();
            await request("REVOKE", (await endpoint("revocation_endpoint")).href, {
              method: "POST",
              body: new URLSearchParams({
                token: saved.refresh,
                token_type_hint: "refresh_token",
                client_id: this.profile.client,
              }),
            });
          }
        } catch {
          this.problem = "REMOTE_REVOCATION_UNCONFIRMED";
        }
        await this.pi.logout(provider);
        this.profile = { host: this.profile.host, models: [] };
        await this.save();
        this.register();
      }
    } catch (e) {
      this.failure(e);
    } finally {
      this.busy = false;
    }
    return this.status();
  }
  private failure(error: unknown) {
    if (error instanceof PlanFailure) {
      this.problem = error.message;
      return;
    }
    this.problem =
      error instanceof Error &&
      ["PLAN_PERMISSION_REQUIRED", "USAGE_LIMIT", "SIGN_IN_REQUIRED"].includes(
        error.message,
      )
        ? error.message
        : "CONNECTION_FAILED";
  }
}
