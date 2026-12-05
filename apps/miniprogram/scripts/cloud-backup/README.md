# 亿辉小程序生产数据自动备份工具（宝塔 Linux 服务器版）

本工具部署在你的腾讯云轻量应用服务器（OpenCloudOS 9 + 宝塔 Linux 面板）上，每天定时自动从微信云开发生产环境拉取：

1. **全部云数据库集合**：自动扫描生产环境所有集合（以后新增集合也自动备，不遗漏），使用微信官方导出接口生成微信云开发原生导入格式的 `.json`（JSON Lines）文件并打包为 `.zip`，完整保留 `Date` 等数据类型，Windows 下载后一次解压即可在控制台一键导入恢复。
2. **全部图片 / 合同 / 凭证等云存储文件**：自动从导出的数据库记录中提取全部 `cloud://` 文件，按原始目录结构**增量下载**到轻量服务器（已下载过的自动跳过，省流量、速度快）。
3. **自动防爆盘与长期归档**：默认保留最近 30 天每日压缩包 + 每月 1 号月度归档（最多 12 个月）；当 40GB 系统盘剩余空间低于 5GB 时自动跳过图片同步并邮件告警。
4. **邮箱报告与告警**：直接复用你现有的 SMTP 邮箱配置，支持每天成功简报 + 异常即时告警。

---

## 一、 部署前准备（只需做一次）

### 1. 在微信公众平台配置 IP 白名单
1. 登录 [微信公众平台](https://mp.weixin.qq.com/) → **开发管理** → **开发设置**。
2. 找到 **服务器域名 / IP 白名单**，将你这台**腾讯云轻量服务器的公网 IP** 加入小程序的「IP 白名单」。
3. 顺手记下小程序的 **AppID** 和 **AppSecret**。

### 2. 在宝塔面板安装 Node.js（若已安装可跳过）
1. 登录宝塔面板 → 左侧 **软件商店** → 搜索并安装 **Node.js版本管理器**。
2. 打开它，安装 **Node.js v20（LTS）**，并在页面顶部把 **命令行版本** 设为 v20。

---

## 二、 上传脚本并配置（宝塔网页端即可完成）

### 1. 上传本文件夹到服务器
1. 打开宝塔左侧 **文件**，进入 `/www/wwwroot/`（或 `/opt/`），新建文件夹 `yihui-cloud-backup`。
2. 把本目录（`scripts/cloud-backup/`）下的所有文件上传进去。

### 2. 安装依赖（只需安装 1 个包）
在宝塔 **文件** 中进入 `/www/wwwroot/yihui-cloud-backup`，点击顶部 **终端**，执行：
```bash
npm install --omit=dev
```

### 3. 创建并填写 `.env` 配置文件
在 `/www/wwwroot/yihui-cloud-backup` 目录中，把 `.env.example` 复制一份改名为 `.env`，打开填写你的配置：
- `WX_APPID`：小程序 AppID
- `WX_APPSECRET`：小程序 AppSecret
- `WX_CLOUD_ENV`：生产云环境 ID
- `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM`：填你现在项目里已经在用的邮箱 SMTP 参数即可
- `ALERT_EMAIL_TO`：接收备份报告与告警的邮箱（多个用英文逗号隔开）

> **安全加固**：保存 `.env` 后，在终端执行一次权限锁定（防止其他用户读取密钥）：
> ```bash
> chmod 600 /www/wwwroot/yihui-cloud-backup/.env
> ```

---

## 三、 先手动测试（验证邮箱 + 跑通首次全量备份）

在 `/www/wwwroot/yihui-cloud-backup` 的终端里依次运行：

### 第 1 步：测试邮箱通知是否畅通
```bash
npm run test-mail
```
看到 `[mailer] 测试邮件已成功发送` 且你的邮箱收到测试邮件，说明邮箱告警通道已打通。

### 第 2 步：手动执行一次完整备份
```bash
npm run backup
```
首次运行会把全部数据库集合和历史图片/合同一次性拉取下来（之后每天只增量拉取新图片，几秒就完）。
跑完后去宝塔 **文件 → `/www/backup/yihui-cloud/`** 就能看到：
```text
/www/backup/yihui-cloud/
├── db/
│   └── db_2026-12-05.zip         # 每日全量数据库压缩包（Windows 一次解压）
├── db-monthly/
│   └── db_2026-12.zip            # 每月 1 号长期归档
└── storage/
    ├── _storage_index.json       # fileID 与本地路径映射索引
    ├── project-contract/         # 合同文件
    ├── project-previw-images/    # 预览图片
    └── ...                       # 凭证、案例图、头像等全部业务文件
```

---

## 四、 在宝塔设置每天自动定时备份

1. 打开宝塔左侧菜单 **计划任务** → **添加任务**。
2. 按下面填写：
   - **任务类型**：`Shell脚本`
   - **任务名称**：`亿辉小程序生产数据自动备份`
   - **执行周期**：`每天` → `3 点 30 分`（避开凌晨 2 点的 `cronService` 定时任务）
   - **脚本内容**：
     ```bash
     #!/bin/bash
     export PATH=$PATH:/usr/local/bin:/www/server/nodejs/v20/bin
     cd /www/wwwroot/yihui-cloud-backup && node backup.js
     ```
     > 如果你安装的 Node 路径略有不同，可以先在终端敲 `which node` 查看实际路径，把上面脚本里的 `node` 换成完整路径（例如 `/www/server/nodejs/v20.18.0/bin/node backup.js`），最稳妥！
3. 保存后点一次右侧的 **执行**，然后点 **日志** 确认计划任务环境也能正常跑通。

---

## 五、 数据如何恢复（建议每月在测试环境演练一次）

1. **恢复数据库**：
   - 在宝塔 **文件** 中进入 `/www/backup/yihui-cloud/db/`，下载对应日期的 `db_YYYY-MM-DD.zip` 到电脑并直接解压（一次即可看到全部 `.json` 文件）。
   - 打开微信开发者工具 → **云开发控制台** → **数据库** → 选中目标集合 → 点 **导入** → 选择解压出的 `<集合名>.json` 文件（格式选 JSON，冲突处理按需选覆盖或跳过）即可完整恢复（日期字段完好无损）。
   - *说明*：该 `.json` 文件采用微信云开发/MongoDB 官方要求的每行一条对象格式（对象间无逗号、外层无方括号），用普通代码编辑器打开时可能出现红色语法提示，属正常现象，**请勿手动修改格式**，直接导入控制台即可。
2. **恢复图片 / 合同文件**：
   - 在 `/www/backup/yihui-cloud/storage/` 中按原目录结构保存着所有图片与附件，对照 `_storage_index.json` 上传回云存储同路径即可恢复访问。
