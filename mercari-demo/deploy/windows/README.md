# 部署到 Windows Server（已有 nginx）

架构：用户 → 已有 nginx（按域名分流）→ Node（127.0.0.1:3000，Windows 服务）→ Mercari

服务器需能稳定访问 Mercari（日本 / 香港等）。

## 对已有 nginx 的改动（只有这些）

| 改动 | 说明 |
|---|---|
| 新增 `conf\mercari-demo.conf` | 本站点的 server 块、图片缓存、upstream |
| 新增 `conf\mercari-locations.conf` | 转发规则 |
| `nginx.conf` 的 `http {` 后插入一行 `include mercari-demo.conf;` | 修改前自动备份为 `nginx.conf.时间戳.bak` |
| 新建 `cache\mercari_img` 目录 | 图片磁盘缓存，上限 5GB |

- 只按 `server_name` 匹配你的新域名，**其他站点不受影响**
- 先 `nginx -t` 检查，**失败自动回滚**；通过后 `nginx -s reload` 平滑重载，不中断已有站点
- 不会重启、不会重新注册 nginx 服务，不改防火墙

## 1. 准备

| 软件 | 下载 | 放到 |
|---|---|---|
| Node.js 22+ LTS（推荐最新 LTS） | https://nodejs.org （.msi） | 默认安装 |
| NSSM | https://nssm.cc/download | `win64\nssm.exe` → `C:\nssm\nssm.exe` |

把整个 `mercari-demo` 文件夹（含 `deploy`）复制到服务器，例如 `C:\deploy\mercari-demo`。

域名 A 记录指向服务器 IP。

## 2. 安装

管理员 PowerShell：

```powershell
cd C:\deploy\mercari-demo\deploy\windows

# 只用 HTTP
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Domain shop.example.com

# 已有证书，直接配 HTTPS（80 自动跳转 443）
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Domain shop.example.com -SslCert C:\ssl\shop.pem -SslKey C:\ssl\shop.key
```

nginx 目录会从正在运行的 nginx 进程自动识别；识别不到或有多个时手动指定：

```powershell
... -NginxDir D:\nginx-1.26.2
# 配置文件不在默认位置（不是 <nginx目录>\conf\nginx.conf）时：
... -NginxConf D:\nginx\conf\my.conf
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `-Domain` | 必填 | 本站域名 |
| `-NginxDir` | 自动识别 | nginx.exe 所在目录 |
| `-NginxConf` | `<NginxDir>\conf\nginx.conf` | 主配置文件 |
| `-Listen` | 80 | nginx HTTP 端口（已有站点用 80 时共用即可） |
| `-SslCert` / `-SslKey` | 空 | 证书和私钥路径 |
| `-Port` | 3000 | Node 内部端口，被占用时脚本会提示换一个 |
| `-AppDir` | `C:\mercari-demo` | 程序目录 |
| `-Nssm` | `C:\nssm\nssm.exe` | NSSM 路径 |
| `-Rate` | 4.3258 | 100 日元兑人民币 |
| `-RateLimit` | 30 | 每 IP 每分钟 API 请求数 |
| `-GoogleClientId` / `-GoogleClientSecret` | 空 | 谷歌登录，见 [../OAUTH.md](../OAUTH.md) |
| `-WechatAppId` / `-WechatSecret` | 空 | 微信扫码登录（开放平台网站应用） |
| `-WechatMpAppId` / `-WechatMpSecret` / `-WechatMpVerify` | 空 | 微信内免扫码（服务号网页授权） |
| `-PublicUrl` | `https://域名`（有证书）或 `http://域名` | 第三方登录回调地址的前缀 |

脚本可重复运行（例如换证书、改端口），不会重复插入 include。

## 3. 没有证书时申请 HTTPS（win-acme）

先用 HTTP 装好，然后：

```powershell
C:\win-acme\wacs.exe --source manual --host shop.example.com --validation filesystem --webroot <nginx目录>\html --store pemfiles --pemfilespath C:\ssl
```

再带证书重新运行一次安装脚本：

```powershell
.\install.ps1 -Domain shop.example.com -SslCert C:\ssl\shop.example.com-chain.pem -SslKey C:\ssl\shop.example.com-key.pem
```

（win-acme 会自动续期；续期后需 `nginx -s reload`，可在 wacs 里配置 `--installation script` 执行。）

## 4. 卸载

```powershell
.\install.ps1 -Domain shop.example.com -Uninstall
```

删除 Node 服务、两个站点配置文件和 include 行，然后 reload。程序目录和图片缓存保留。

## 日常运维

```powershell
Get-Service mercari-demo
Restart-Service mercari-demo
Get-Content C:\mercari-demo\logs\err.log -Tail 50
Get-Content <nginx目录>\logs\mercari-demo.error.log -Tail 50
```

**更新代码**：覆盖 `C:\mercari-demo\` 下的 `server.js`、`mercari.js`、`account.js`、`store.js`、`migrate.js`、`oauth.js`、`admin.js`、`rate.js`、`recommend.js`、`fees.js`、`manage.js`、`index.html`、`admin.html`、`package.json`（不要动 `data\` 目录，里面是 SQLite 数据库 mercari.db，用户和订单都在里面），再 `Restart-Service mercari-demo`。

**备份数据库**：先 `Stop-Service mercari-demo`，复制整个 data 目录到备份位置，再 `Start-Service mercari-demo`。

**管理后台**：`https://你的域名/admin`。首次使用需设置管理员，令牌在 `C:\mercari-demo\logs\out.log` 里，步骤见 [../ADMIN.md](../ADMIN.md)。第三方登录可直接在后台配置，不必重装。

## 常见问题

- **`conflicting server name`**：域名已在别的站点配置里出现，脚本会回滚并提示文件位置，删掉旧的 server_name 后重跑。
- **`duplicate upstream "mercari_demo"` / `keys_zone`**：说明之前手动加过同名配置，删掉旧的后重跑。
- **reload 后访问还是旧站点**：确认访问的是 `-Domain` 指定的域名；按 IP 访问会落到 nginx 的默认站点。
- **前面有 CDN**：在 nginx 里配置 `set_real_ip_from` + `real_ip_header` 取真实 IP，否则限流会把 CDN 当成一个用户。
