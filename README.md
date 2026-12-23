# Handwise

自建云浏览器，给 AI 用的。Docker 里跑一个真 Chromium，模型通过 MCP 操作它：扩展看页面，xdotool 真实鼠标键盘输入，非 CDP。

## 启动

```bash
cp .env.example .env   # 改 BROWSER_TOKEN 和 VNC_PASSWORD
docker compose up -d --build
```

- 观看/接管页面：http://127.0.0.1:6080
- MCP 地址：`http://127.0.0.1:8787/mcp`（Streamable HTTP，请求头 `Authorization: Bearer <BROWSER_TOKEN>`）

## 模式

`.env` 里 `HANDWISE_MODE` 三选一，不设自动判断：

- `direct`：主模型自己一步步操作（observe/click/type 等工具）
- `subtask`：主模型派任务（run_task），子代理自己做完汇报。需要配 planner 模型
- `hybrid`：两种都有

planner 模型在 `.env` 配 `MODEL_BASE_URL` / `MODEL_NAME` / `MODEL_API_KEY`（OpenAI 兼容接口）。不配就只有 direct。

## 使用

派任务就一句话说清目标，子代理自己拆步骤。登录时任务里给了账号密码它自己填；短信验证码它点获取后停下来问你要码，你发给它它填；扫码和滑块需要你本人，任务会返回一个链接，点开就能看画面并接管，操作完点「完成」交回去。登录态存在 profile 里，下次不用再登。

默认只能看不能控制，点接管后模型暂停。窗口锁定，不能拖拽缩放最小化。

## 工具

子任务（subtask / hybrid）：

- `run_task` 派任务，子代理自己做
- `get_task` 查进度，等人工时带免密链接
- `answer_question` 回复子代理（传验证码、扫码完成等）
- `task_pause` / `task_resume` / `cancel_task` 暂停、恢复、取消任务

直连（direct / hybrid）：

- `observe` 看页面（可交互元素 + 正文）
- `screenshot` 截图
- `click` / `move` 点击、移动鼠标
- `type` 输入文字，`key` 按键，`scroll` 滚动
- `navigate` 打开网址，`wait` 等待
- `tabs` / `tab_new` / `tab_switch` / `tab_close` 标签页
- `ask_human` 找人（扫码、滑块、要验证码），自动附免密链接

通用（所有模式）：

- `create_view_link` 生成免密观看链接
- `restart_browser` 重启浏览器（登录态保留）
- `get_timezone` / `set_timezone` 查看、修改时区

## 配置

常用就这几个，其余见 `.env.example`：

| 变量 | 说明 |
|---|---|
| `BROWSER_TOKEN` | MCP 鉴权，必填 |
| `VNC_PASSWORD` | 观看/接管密码，必填，不能和上面相同 |
| `HANDWISE_MODE` | direct / subtask / hybrid |
| `MODEL_*` | planner 模型配置 |
| `TZ` | 时区，默认 Asia/Shanghai |

端口都绑本机。不要把 8787/6080 直接暴露公网，要远程用走 Tailscale 或带鉴权的反代。

## 开发

```bash
npm test
npm run check
```

## 许可证

Apache-2.0
