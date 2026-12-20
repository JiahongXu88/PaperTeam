import { it, expect, vi } from "vitest";
import { screen, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "./helpers.js";
import { ChatGPTPanel } from "../src/components/settings/ChatGPTPanel.js";
import { apiClient } from "../src/api/client.js";

it("shows material boundary, pending browser link and signed-in controls", async () => {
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
    expect((await screen.findByText("前往 OpenAI 授权")).getAttribute("rel")).toBe("noreferrer");
    fireEvent.click(await screen.findByText("退出登录",{}, {timeout:5000}));
    expect(await screen.findByText(/未连接/)).toBeTruthy();
    expect(post).toHaveBeenCalledWith("/api/chatgpt/logout",{});
  } finally { post.mockRestore(); }
},10000);
