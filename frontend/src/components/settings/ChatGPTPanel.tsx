import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../../api/client.js";

type Account = {
  connected: boolean;
  busy: boolean;
  problem?: string;
  models: string[];
  url?: string;
};
const request = (op: string) =>
  apiClient.post<Account>("/api/chatgpt/" + op, {});

export function ChatGPTPanel() {
  const cache = useQueryClient();
  const [link, setLink] = useState("");
  const status = useQuery({
    queryKey: ["chatgpt-plan"],
    queryFn: () => request("status"),
    retry: false,
    refetchInterval: (q) => (q.state.data?.busy ? 2000 : false),
  });
  const action = useMutation({
    mutationFn: async (op: string) => {
      const result = await request(op);
      if (result.url) {
        const url = new URL(result.url);
        if (op !== "login" || url.origin !== "https://auth.openai.com" ||
            url.pathname !== "/api/accounts/authorize" || url.username || url.password) {
          throw new Error("Invalid authorization URL");
        }
      }
      return result;
    },
    onSuccess: (result) => {
      setLink(result.url ?? "");
      cache.setQueryData(["chatgpt-plan"], result);
      void cache.invalidateQueries({ queryKey: ["model-settings"] });
    },
  });
  function login() {
    // Reserve a tab during the click, before the async PKCE setup loses user activation.
    let tab: Window | null = null;
    try {
      tab = window.open("about:blank", "_blank");
      if (tab) {
        tab.opener = null;
        tab.document.title = "PaperTeam";
        tab.document.body.textContent = "正在前往 OpenAI 授权…";
      }
    } catch {
      tab?.close();
      tab = null;
    }
    action.mutate("login", {
      onSuccess: ({ url }) => {
        if (!tab || tab.closed) return;
        if (!url) return tab.close();
        try {
          const link = tab.document.createElement("a");
          link.href = url;
          link.rel = "noreferrer";
          link.click();
        } catch {
          tab.close();
        }
      },
      onError: () => tab?.close(),
    });
  }
  const data = status.data;
  useEffect(() => {
    if (data && !data.busy) {
      setLink("");
      void cache.invalidateQueries({ queryKey: ["model-settings"] });
    }
  }, [cache, data?.busy, data?.connected]);
  if (!data) return null;
  const locked = data.busy || action.isPending;
  return (
    <section className="settings-block" aria-label="ChatGPT">
      <h2 className="panel-title">
        ChatGPT ·{" "}
        {data.busy ? "等待授权" : data.connected ? "已连接" : "未连接"}
      </h2>
      <p>
        仅限本人本机使用。选择此提供商后，任务提示、稿件片段和工具结果会发送至
        OpenAI，使用 ChatGPT 计划额度。请先确认材料授权。
      </p>
      <div className="form-actions">
        <button
          className="btn"
          disabled={locked}
          onClick={login}
        >
          Sign in with ChatGPT
        </button>
        {data.busy && link && (
          <a href={link} target="_blank" rel="noreferrer">
            未自动打开？前往 OpenAI 授权
          </a>
        )}
        {data.connected && (
          <>
            <button
              className="btn"
              disabled={locked}
              onClick={() => action.mutate("models")}
            >
              刷新可用模型
            </button>
            <button
              className="btn"
              disabled={locked}
              onClick={() => action.mutate("logout")}
            >
              退出登录
            </button>
          </>
        )}
        <a
          href="https://chatgpt.com/settings/usage"
          target="_blank"
          rel="noreferrer"
        >
          管理用量
        </a>
      </div>
      {data.connected && (
        <p>
          刷新后在默认模型或角色设置中选择 paperteam-chatgpt。
          {data.models.join(" · ")}
        </p>
      )}
      {(data.problem || action.isError) && (
        <p role="alert">
          {data.problem === "CALLBACK_TIMEOUT" && !action.isError
            ? "授权已超时，请重新点击 Sign in with ChatGPT。"
            : (data.problem ?? "连接失败") + " · 请检查授权和用量。若撤销未确认，请在 ChatGPT 设置中断开连接。"}
        </p>
      )}
    </section>
  );
}
