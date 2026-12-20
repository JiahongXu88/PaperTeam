import { it, expect, vi } from "vitest";
import { screen, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "./helpers.js";
import { ChatGPTPanel } from "../src/components/settings/ChatGPTPanel.js";
import { apiClient } from "../src/api/client.js";

it("shows material boundary, pending browser link and signed-in controls", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const post = vi.spyOn(apiClient, "post");
  try {
    const disconnected = { connected:false, busy:false, models:[] };
    const connected = { connected:true, busy:false, models:["fixture-model"] };
    post.mockResolvedValueOnce(disconnected)
      .mockResolvedValueOnce({ ...disconnected, busy:true, url:"https://auth.openai.com/api/accounts/authorize" })
      .mockResolvedValueOnce(connected)
      .mockResolvedValueOnce(disconnected);
    renderWithProviders(<ChatGPTPanel/>);
    const login = await screen.findByText("Sign in with ChatGPT");
    expect(screen.getByText(/工具结果/)).toBeTruthy();
    fireEvent.click(login);
    expect((await screen.findByText(/前往 OpenAI 授权/)).getAttribute("rel")).toBe("noreferrer");
    fireEvent.click(await screen.findByText("退出登录",{}, {timeout:5000}));
    expect(await screen.findByText(/未连接/)).toBeTruthy();
    expect(post).toHaveBeenCalledWith("/api/chatgpt/logout",{});
  } finally { post.mockRestore(); open.mockRestore(); }
},10000);


it.each([true, false])("opens only the official authorization page in the reserved tab (valid=%s)", async valid => {
  const url = valid ? "https://auth.openai.com/api/accounts/authorize?state=fixture"
    : "https://auth.openai.com.invalid/api/accounts/authorize";
  const idle = { connected:false, busy:false, models:[] };
  const post = vi.spyOn(apiClient, "post").mockResolvedValueOnce(idle)
    .mockResolvedValueOnce({...idle,busy:true,url});
  const click = vi.fn();
  const anchor = {href:"",rel:"",click};
  const tab = {opener:window,close:vi.fn(),document:{body:{},createElement:()=>anchor}};
  const open = vi.spyOn(window,"open").mockReturnValue(tab as unknown as Window);
  try {
    renderWithProviders(<ChatGPTPanel/>);
    fireEvent.click(await screen.findByText("Sign in with ChatGPT"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.opener).toBeNull();
    if (valid) {
      await screen.findByText(/前往 OpenAI 授权/);
      expect(click).toHaveBeenCalledTimes(1);
      expect(anchor).toMatchObject({href:url,rel:"noreferrer"});
    } else {
      await screen.findByRole("alert");
      expect(tab.close).toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(screen.queryByText(/前往 OpenAI 授权/)).toBeNull();
    }
  } finally { open.mockRestore(); post.mockRestore(); }
});

it("shows missing capabilities and picks a live model without saving", async () => {
  const post = vi.spyOn(apiClient,"post").mockResolvedValue({
    connected:true,busy:false,models:["future-sol"],accountModelCount:2,liveModels:["future-sol"],
    unavailable:[{id:"missing",name:"missing",message:"暂缺上下文配置"}],
  });
  const pick=vi.fn();
  try {
    renderWithProviders(<ChatGPTPanel onPick={pick}/>);
    fireEvent.click(await screen.findByText(/future-sol · 在线识别/));
    expect(pick).toHaveBeenCalledWith("future-sol");
    expect(screen.getByText(/missing 暂不可选/)).toBeInTheDocument();
    expect(screen.getByText("更换账号")).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
  } finally { post.mockRestore(); }
});
