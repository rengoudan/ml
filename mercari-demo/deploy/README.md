# 部署到 nginx 服务器

架构：用户 → nginx（80/443，图片缓存）→ Node（127.0.0.1:3000）→ Mercari

服务器需放在能稳定访问 Mercari 的地区（日本 / 香港等）。以下以 Ubuntu 22.04+ 为例。

## 1. 安装 Node 22+ 和 nginx

```bash
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt-get install -y nodejs nginx
node -v   # 需 >= 22
```

## 2. 上传代码

运行需要 `server.js`、`mercari.js`、`account.js`、`store.js`、`migrate.js`、`oauth.js`、`admin.js`、`rate.js`、`recommend.js`、`fees.js`、`manage.js`、`index.html`、`admin.html`、`package.json`，`deploy/` 是配置文件。不需要 npm 安装任何依赖：数据库使用 Node 内置的 `node:sqlite`，**需要 Node 22.13 或更新版本**（推荐最新 LTS）。用户、订单、收藏数据保存在 SQLite 数据库 `data/mercari.db`（可用环境变量 `DATA_DIR` 改位置），更新代码时不要覆盖或删除它。

```bash
# 服务器上先建目录
sudo mkdir -p /opt/mercari-demo
# 在本机 mercari-demo 目录下执行
scp -r server.js mercari.js account.js store.js migrate.js oauth.js admin.js rate.js recommend.js fees.js manage.js index.html admin.html package.json deploy root@你的服务器IP:/opt/mercari-demo/
```

以下命令都在服务器的 `/opt/mercari-demo` 目录下执行。

先确认服务器能连上 Mercari：

```bash
cd /opt/mercari-demo && node mercari.js 初音ミク | head -20
```

## 3. 用 systemd 常驻运行

```bash
# 数据目录：服务以 www-data 运行，需要可写
sudo mkdir -p /opt/mercari-demo/data && sudo chown www-data /opt/mercari-demo/data
sudo cp deploy/mercari-demo.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mercari-demo
sudo systemctl status mercari-demo
curl -s "http://127.0.0.1:3000/api/search?cat=anime" | head -c 200
```

日志：`journalctl -u mercari-demo -f`

## 4. 配置 nginx

```bash
sudo mkdir -p /var/cache/nginx/mercari_img && sudo chown www-data /var/cache/nginx/mercari_img
sudo cp deploy/nginx.conf /etc/nginx/conf.d/mercari-demo.conf
sudo sed -i 's/example.com/你的域名/' /etc/nginx/conf.d/mercari-demo.conf
sudo nginx -t && sudo systemctl reload nginx
```

## 5. HTTPS

```bash
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d 你的域名
```

## 6. 验证

```bash
curl -I http://你的域名/
# 同一张图请求两次，第二次应为 X-Cache: HIT
curl -sI "http://你的域名/img?u=https%3A%2F%2Fstatic.mercdn.net%2Fthumb%2Fitem%2Fwebp%2Fm77787549439_1.jpg" | grep X-Cache
```

## 更新代码

```bash
# 先备份数据库（在线备份，服务可以不停）
node -e "const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync('/opt/mercari-demo/data/mercari.db'); d.exec(\"VACUUM INTO '/opt/mercari-demo/data/mercari-backup.db'\"); d.close(); console.log('备份完成')"
scp server.js mercari.js account.js store.js migrate.js oauth.js admin.js rate.js recommend.js fees.js manage.js index.html admin.html package.json root@服务器IP:/opt/mercari-demo/
sudo systemctl restart mercari-demo
```

数据库结构由程序在启动时自动创建和升级，不需要手动执行 SQL。

## 可调参数（在 service 文件里改，改完 `daemon-reload` + `restart`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 3000 | Node 端口 |
| `HOST` | 127.0.0.1 | 只监听本机，勿改成 0.0.0.0 |
| `RATE` | 4.3258 | 100 日元兑人民币。管理后台「汇率设置」里保存过的值优先，后台未设置或点了恢复时才用这里的值 |
| `RATE_LIMIT` | 30 | 每 IP 每分钟 API 请求上限 |
| `DATA_DIR` | `./data` | 数据目录，其中是 SQLite 数据库 `mercari.db` |

管理后台在 `/admin`，首次使用见 [ADMIN.md](ADMIN.md)（设置首位管理员）。第三方登录（谷歌 / 微信）可直接在后台配置，也可以用环境变量，见 [OAUTH.md](OAUTH.md)。

## 注意

- 防火墙只开放 80/443，不要开放 3000。
- 若前面再套 CDN，需让 nginx 从 CDN 传来的头里取真实 IP（`set_real_ip_from` + `real_ip_header`），否则限流会把整个 CDN 当成一个用户。
- 国内 CDN 节点要求域名完成 ICP 备案。
