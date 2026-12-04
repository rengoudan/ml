# 第三方登录配置（谷歌 / 微信）

不配置时登录框里不会出现对应按钮，账号密码登录照常可用。三种方式可以只开其中几种。

| 方式 | 用在哪 | 需要什么 | 费用与门槛 |
|---|---|---|---|
| 谷歌 | 所有浏览器 | Google Cloud 的 OAuth 客户端 | 免费；**用户需能访问 Google**（国内用户一般要翻墙） |
| 微信扫码 | 电脑浏览器：页面跳到微信二维码，用手机扫码确认 | 微信开放平台「网站应用」 | 开放平台需**企业开发者认证**（300 元/年）；网站需 ICP 备案 |
| 微信内免扫码 | 在微信里打开本站（聊天里点链接等） | 微信**服务号**（已认证）的「网页授权」 | 服务号认证 300 元/年 |

> 只配网站应用时，在微信里打开本站也会走扫码页，体验不好；建议同时配服务号。
> 两者要绑定到**同一个开放平台账号**下，才能凭 unionid 认出是同一个人；否则同一个人在电脑和微信里登录会变成两个账号。
> 手机上的普通浏览器（非微信内）无法用微信登录：扫码页需要另一台设备来扫。

回调地址都由 `PUBLIC_URL` 拼出，务必和平台后台填写的**完全一致**（协议、域名、端口）：

| 平台 | 回调地址 |
|---|---|
| 谷歌 | `https://你的域名/api/auth/google/callback` |
| 微信 | `https://你的域名/api/auth/wechat/callback` |

## 1. 谷歌

1. 打开 <https://console.cloud.google.com/> → 新建项目。
2. 「API 和服务 → OAuth 同意屏幕」：用户类型选「外部」，填应用名称、支持邮箱；范围保留默认的 `openid`、`email`、`profile`。
   测试阶段只有「测试用户」里的账号能登录；正式上线点「发布应用」。
3. 「API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID」：
   - 应用类型：**Web 应用**
   - 已获授权的 JavaScript 来源：`https://你的域名`
   - 已获授权的重定向 URI：`https://你的域名/api/auth/google/callback`
4. 记下「客户端 ID」和「客户端密钥」。

## 2. 微信扫码（开放平台网站应用）

1. 在 <https://open.weixin.qq.com/> 注册并完成**开发者资质认证**。
2. 「管理中心 → 网站应用 → 创建网站应用」，审核通过后得到 **AppID / AppSecret**。
3. 在应用详情里把「授权回调域」设为 `你的域名`（**只填域名**，不带 `https://`、不带路径）。

## 3. 微信内免扫码（服务号网页授权，可选）

1. 在 <https://mp.weixin.qq.com/> 登录**已认证的服务号**。
2. 「设置与开发 → 基本配置」里拿到 **AppID / AppSecret**；把服务器出口 IP 加进「IP 白名单」。
3. 「设置与开发 → 公众号设置 → 功能设置 → 网页授权域名」填 `你的域名`。
   后台会让你下载 `MP_verify_xxxxxxxx.txt`：不用上传文件，把 `xxxxxxxx` 填进下面的 `WECHAT_MP_VERIFY`，本站会自动响应这个文件。
4. 到开放平台「管理中心 → 公众号 → 绑定公众号」，把服务号绑定到网站应用所在的开放平台账号（为了统一 unionid）。

## 4. 填写配置

### 推荐：在管理后台填写

打开 `https://你的域名/admin` →「第三方登录」，填 ID 和密钥后保存，立即生效，不用重启；可用「检测配置」验证凭据是否正确。首次进入后台的方法见 [ADMIN.md](ADMIN.md)。

也可以用下面的环境变量配置（后台填写的值优先，没填的项才用环境变量）。

### Linux（systemd）

密钥写在单独的文件里，不放进 service 文件：

```bash
sudo tee /etc/mercari-demo.env >/dev/null <<'EOF'
PUBLIC_URL=https://你的域名
GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-xxxxxxxx
WECHAT_APPID=wx0000000000000000
WECHAT_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# 可选：服务号（微信内免扫码）
WECHAT_MP_APPID=wx1111111111111111
WECHAT_MP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
WECHAT_MP_VERIFY=xxxxxxxx
EOF
sudo chmod 600 /etc/mercari-demo.env
sudo cp deploy/mercari-demo.service /etc/systemd/system/   # 新版 service 文件会读取这个 env 文件
sudo systemctl daemon-reload && sudo systemctl restart mercari-demo
```

### Windows（install.ps1）

重新运行安装脚本，加上对应参数（不需要的不填）：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Domain shop.example.com -SslCert C:\ssl\shop.pem -SslKey C:\ssl\shop.key `
  -GoogleClientId 'xxxxxxxx.apps.googleusercontent.com' -GoogleClientSecret 'GOCSPX-xxxxxxxx' `
  -WechatAppId 'wx0000000000000000' -WechatSecret 'xxxxxxxx' `
  -WechatMpAppId 'wx1111111111111111' -WechatMpSecret 'xxxxxxxx' -WechatMpVerify 'xxxxxxxx'
```

`-PublicUrl` 默认按是否配了证书推断为 `https://域名` 或 `http://域名`；端口不是 80/443 时手动指定。

## 5. 验证

```bash
curl -s https://你的域名/api/auth/providers      # 应返回 {"google":true,"wechat":true}
curl -s https://你的域名/MP_verify_xxxxxxxx.txt  # 配了服务号时应返回 xxxxxxxx
```

然后在浏览器打开站点 → 登录 → 点「使用 Google 账号登录」或「微信扫码登录」。

常见错误：

| 现象 | 原因 |
|---|---|
| 谷歌页面提示 `redirect_uri_mismatch` | 后台的重定向 URI 和 `PUBLIC_URL` + `/api/auth/google/callback` 不完全一致 |
| 谷歌提示「此应用未经验证」/ 只有部分账号能登录 | 同意屏幕还在测试状态，把账号加入测试用户或发布应用 |
| 微信提示「redirect_uri 参数错误」 | 授权回调域 / 网页授权域名没填或填错（只填域名） |
| 回到本站提示「登录已过期或来源无效」 | 超过 10 分钟才完成授权，或中途换了浏览器 / 清了 Cookie；重新点一次即可 |
| 服务号授权报 40164 | 服务器 IP 不在服务号的 IP 白名单 |

## 账号规则

- 第一次用谷歌或微信登录会自动建一个本站账号（无密码），用户名取自昵称，重名时自动加数字。
- 已登录的用户可以在右上角头像菜单「账号绑定」里绑定谷歌 / 微信，之后用任一方式都能登录同一个账号。
- 一个谷歌 / 微信账号只能绑定一个本站账号。
- 目前没有「解除绑定」和「给第三方账号设置密码」的功能。
