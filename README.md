# TK Replica Studio

面向个人跨境卖家的视频制作工作台。导入商品视频后，可检查分镜、替换商品、调整语言、生成参考图和视频，再对比成片或导出剪映草稿。

## 下载安装（无需配置环境）

普通用户**无需安装 Node.js 或任何运行环境**，直接前往 [Releases 页面](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/tag/v0.5.2) 下载对应安装包即可使用：

| 机型 | 直接下载 | 建议系统 |
| --- | --- | --- |
| Mac · Apple 芯片（M 系列） | [TK-Replica-Studio-0.5.2-arm64.dmg](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/download/v0.5.2/TK-Replica-Studio-0.5.2-arm64.dmg) | macOS 14.0 或更高 |
| Mac · Intel 处理器 | [TK-Replica-Studio-0.5.2-x64.dmg](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/download/v0.5.2/TK-Replica-Studio-0.5.2-x64.dmg) | macOS 13.4 或更高 |
| Windows · Intel / AMD 64 位 | [TK-Replica-Studio-Setup-0.5.2-x64.exe](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/download/v0.5.2/TK-Replica-Studio-Setup-0.5.2-x64.exe) | Windows x64 |
| Mac 校验文件 | [SHA256SUMS](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/download/v0.5.2/SHA256SUMS) | 可选，用于核对文件完整性 |
| Windows 校验文件 | [SHA256SUMS-Windows.txt](https://github.com/qwsd7789-gif/tk-replica-desktop/releases/download/v0.5.2/SHA256SUMS-Windows.txt) | 可选，用于核对安装包 |

- **Windows 安装**：运行下载的 `.exe`，建议使用默认安装目录。测试版未签名，Windows 可能提示发布者未知。
- **查看芯片类型**：点击屏幕左上角苹果图标 →「关于本机」，看「芯片」或「处理器」。
- **Mac 安装方式**：打开下载的 `.dmg`，将 **TK Replica Studio** 拖入「应用程序」文件夹即可。
- **Mac 首次打开提示**：当前 `v0.5.2` 为测试版（未使用 Apple Developer ID 签名及公证），若 macOS 拦截提示无法打开，请到「系统设置 → 隐私与安全性」点击「仍要打开」。
- **Intel 说明**：Intel 版已通过 Apple 芯片 Mac 上的 Rosetta 转译验证，尚未在 Intel 实机验证。

## 使用许可

源码公开，采用[个人使用许可](LICENSE)。允许个人卖家为本人经营的店铺和账号制作带货视频、投放广告。禁止转售软件、套壳分发、代运营、替第三方接单制片及提供收费服务。独立组件按[各自许可](THIRD_PARTY.md)使用。

## 首次使用

- 点击「示例」即可查看双片对比、分镜和提示词，无需登录。
- 拖入一条或多条视频。「高级」内默认在生成参考图后暂停，确认后再生成视频。选择「仅逐步准备」只在本地处理素材，不扣积分。
- 全自动模式会连续进行分析、生图、视频生成和合成。任务队列支持暂停和继续，已提交的付费步骤仍可能完成计费。
- 在「设置」里管理模型。新项目沿用创建时的模型，更换商品会创建副本。

## 官方积分计费

同一账号再次导入相同原片且分析配置一致时，可复用已有分析。更换商品时可复用原片拆镜和转写。图片与视频生成另计。手动重新分析会重新计费。

原片分析页显示各阶段耗时和模型返回的 Token 数。参考图默认同时生成两张，也可在新建项目的高级选项中选择逐张生成。

| 操作 | 积分 |
| --- | --- |
| 标准或精细分析 | 每条前 30 秒 5 积分，超出部分每 15 秒加 3 积分，不足 15 秒按 15 秒计 |
| 生图、重画 | 每张 2 积分 |
| 768p 视频生成、重生成 | 每段每次 15 积分，单段 4–15 秒 |
| 换品副本 | 每次 5 积分 |
| 重新设计人物场景、AI 改写 | 每次 2 积分 |

批量导入按每条原片分别取整。31 秒分析 8 积分，46 秒分析 11 积分。8 秒原片分析一次、生成两张参考图和一段视频共 24 积分。第三方模型按供应商规则另行计费。

## 数据与服务

桌面端公开源码，云端服务单独运行。应用启动会检查连接和版本，已有会话会刷新账号信息。原片分析需要登录，会上传压缩视频、音频、抽帧图和选定的商品图片。生成时将提示词与参考素材提交到所选服务。请先确认素材使用授权。

<details>
<summary>开发者：从源码构建（普通用户无需操作）</summary>

准备 Node.js 22 和 npm。分镜编译器已包含在仓库中。

```bash
npm ci
npm run typecheck
npm run test:core
npm run dev
```

如需神经网络切镜，先运行 `bash scripts/model.sh` 下载并校验 TransNet V2。没有权重时使用 FFmpeg 切镜。运行 `npm run package:mac:dir` 可构建本地测试应用。

维护者发布：在钥匙串中安装 Developer ID Application 证书和对应私钥，运行 `xcrun notarytool store-credentials tk-replica-notary` 保存公证凭据，执行 `npm run release:mac` 完成构建、签名、公证、票据装订与验证。仅发布通过验证的 DMG 和 SHA256SUMS，不要提交密钥或账号凭据。

</details>
