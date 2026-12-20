# PaperTeam CLI

Build with npm --prefix cli run build at the repository root, start the local backend and run node cli/dist/index.js --help. See the [CLI contract](../docs/cli/contract.md) for account, review, evidence, author decisions and manuscript operations. A successful command does not confer publication readiness.

## ChatGPT

Run `npm run dev` at the repository root. Follow [Sign in with ChatGPT](../README.md#sign-in-with-chatgpt) or [中文登录说明](../README.zh-CN.md#用-chatgpt-账号登录). Use `paperteam chatgpt login --open --json` from a local agent, wait for user approval, then check `chatgpt status` and refresh with `chatgpt models`. Keep the short-lived fallback link private. Plain `--json` never opens a browser. Use `chatgpt switch` to sign out and start another login. Changing the default preserves individual roles. Use `chatgpt select --model ID --all-roles` only to explicitly clear role overrides.
