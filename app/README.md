# ReadLadder 开发说明

面向开发者的入口请阅读根目录 [README](../README.md) 的“开发与验证”一节。

- 前端：`src/`（React + TypeScript + Vite；当前界面在 `src/v06/`，样式为 `src/styles-v07.css`、`src/styles-v08.css`）
- 后端：`src-tauri/`（Tauri 2 + Rust；SQLite、PDF 文本块、DeepSeek 调用、OCR 版式翻译、自动更新）
- 常用命令（在本目录执行）：

```powershell
npm ci
npm run build
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\dev.ps1
```

请勿提交 `node_modules/`、`dist/`、`src-tauri/target/`、`.data/`（本地数据库与 PDF）或包含密钥/日志的构建产物。
