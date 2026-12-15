# Gemini Web Bridge (Chrome MV3 Extension)

用于把 Antigravity / Claude Code / Cursor 通过 `start_gemini_research` 发起的反向重调研 / 视觉分析任务，自动派发到你已登录的 `https://gemini.google.com` 网页标签页执行，完成后自动把结果回传给本地 `mac-mcp-server`（`:3848`）。

## 安装步骤（30 秒）
1. 在 Chrome 地址栏打开 `chrome://extensions/`，打开右上角 **「开发者模式」**。
2. 点击 **「加载已解压的扩展程序」**，选择本项目的扩展目录：
   `<本项目目录>/extensions/gemini-web-bridge`
3. 保持一个已登录的 `https://gemini.google.com/app` 标签页打开；协作面板「设置与同步 → 反向调研桥」会自动亮起 **🟢 Gemini Web 扩展在线**。

> 未加载此扩展时，`start_gemini_research(target="auto")` 会自动无缝降级到 **Gemini.app 模式**（自动入协作队列 + 监听 `RESEARCH_NOTE.md` 自动回传）。
