<p align="center"><img src="public/mark.svg" width="88" height="88" alt=""></p>
<h1 align="center">Parallax</h1>
<p align="center">批量标注与多模型评测的本地控制台</p>
<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="docs/guide.md">文档</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.jpg">
  <img src="docs/dashboard-light.jpg" width="100%" alt="Parallax 控制台（模拟数据）">
</picture>

## 安装

先安装 [Node.js 24+](https://nodejs.org/)。如果下载的是 ZIP，在解压目录运行最后两行命令。

```sh
git clone https://github.com/LQF39466/LLM-Req.git
cd LLM-Req
npm ci
npm start
```

### 可选组件

- **Agent Skill**　打开[快速设置](http://127.0.0.1:3210/#setup)，为 Codex、Claude Code 或 Antigravity 安装 `parallax`。
- **Python 客户端**（Python 3.9+）　在项目目录运行 `python -m pip install .`。

<p align="center"><sub>made with GPT-6.3 Astra</sub></p>
