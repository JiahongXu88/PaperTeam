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
    mutationFn: request,
    onSuccess: (result) => {
      setLink(result.url ?? "");
      cache.setQueryData(["chatgpt-plan"], result);
      void cache.invalidateQueries({ queryKey: ["model-settings"] });
    },
  });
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
          onClick={() => action.mutate("login")}
        >
          Sign in with ChatGPT
        </button>
        {data.busy && link && (
          <a href={link} target="_blank" rel="noreferrer">
            前往 OpenAI 授权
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
          {data.problem ?? "连接失败"} · 请检查授权和用量。若撤销未确认，请在
          ChatGPT 设置中断开连接。
        </p>
      )}
    </section>
  );
}
