<#
  煤炉市集 Demo —— Windows Server 一键安装（服务器已有 nginx）

  用管理员身份运行 PowerShell：
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Domain shop.example.com

  已有 HTTPS 证书时一并配置：
    ... -Domain shop.example.com -SslCert C:\ssl\shop.pem -SslKey C:\ssl\shop.key

  卸载（删除服务和站点配置，不动其他站点）：
    ... -Domain shop.example.com -Uninstall

  前置（手动安装，脚本不联网下载）：
    - Node.js 18+（https://nodejs.org）
    - NSSM（https://nssm.cc/download，win64\nssm.exe 放到 C:\nssm\nssm.exe）

  对已有 nginx 只做三件事：
    1. 在 conf 目录新增 mercari-demo.conf、mercari-locations.conf
    2. 在 nginx.conf 的 http { 后插入一行 include mercari-demo.conf;（先备份）
    3. nginx -t 通过后 nginx -s reload；不通过则自动回滚
#>
param(
  [Parameter(Mandatory = $true)][string]$Domain,
  [string]$NginxDir  = '',                 # 留空则从正在运行的 nginx 进程自动识别
  [string]$NginxConf = '',                 # 留空则为 <NginxDir>\conf\nginx.conf
  [string]$AppDir    = 'C:\mercari-demo',
  [string]$Nssm      = 'C:\nssm\nssm.exe',
  [int]$Port         = 3000,               # Node 内部端口
  [int]$Listen       = 80,                 # nginx HTTP 端口
  [string]$SslCert   = '',                 # 证书（pem/crt，含中间证书）
  [string]$SslKey    = '',                 # 私钥
  [string]$Rate      = '4.3258',
  [int]$RateLimit    = 30,
  # 第三方登录（可选，见 deploy\OAUTH.md）；不填则不显示对应按钮
  [string]$PublicUrl          = '',        # 默认按 -SslCert 推断为 https://域名 或 http://域名
  [string]$GoogleClientId     = '',
  [string]$GoogleClientSecret = '',
  [string]$WechatAppId        = '',        # 微信开放平台 网站应用
  [string]$WechatSecret       = '',
  [string]$WechatMpAppId      = '',        # 微信公众号（服务号），微信内免扫码
  [string]$WechatMpSecret     = '',
  [string]$WechatMpVerify     = '',        # 公众号后台给的 MP_verify_xxx.txt 里的 xxx
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$src  = Resolve-Path (Join-Path $here '..\..')
$utf8 = New-Object System.Text.UTF8Encoding($false)   # nginx 不认 BOM
$IncludeLine = 'include mercari-demo.conf;  # mercari-demo'

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-NoBom($path, $text) { [IO.File]::WriteAllText($path, $text, $utf8) }

# 带 Host 头请求（Invoke-WebRequest 在 PS 5.1 不能改 Host）
function Test-Http($url, $hostName) {
  $req = [Net.HttpWebRequest]::Create($url)
  $req.Host = $hostName
  $req.Timeout = 30000
  $req.ServerCertificateValidationCallback = { $true }
  try { $res = $req.GetResponse() } catch [Net.WebException] { $res = $_.Exception.Response; if (-not $res) { throw } }
  $code = [int]$res.StatusCode
  $len = (New-Object IO.StreamReader($res.GetResponseStream())).ReadToEnd().Length
  $res.Close()
  return "HTTP $code，$len 字节"
}

# 在 nginx 目录下执行 nginx 命令（Windows 版 nginx 以当前目录为 prefix）
function Invoke-Nginx([string[]]$NgArgs) {
  $ErrorActionPreference = 'Continue'     # nginx 把结果写到 stderr，PS 5.1 下 Stop 会直接抛异常
  Push-Location $NginxDir
  try {
    $out = & .\nginx.exe -c $NginxConf @NgArgs 2>&1
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  $out | ForEach-Object { Write-Host "    $_" }
  return $code
}

# 在 http { 后插入 include（已存在则跳过）
function Add-Include($text) {
  if ($text -match [regex]::Escape('include mercari-demo.conf;')) { return $text }
  $m = [regex]::Match($text, '(?m)^[ \t]*http\s*\{[^\r\n]*\r?\n')
  if (-not $m.Success) { throw "nginx.conf 里没找到 'http {'，请手动在 http{} 内加入：$IncludeLine" }
  return $text.Insert($m.Index + $m.Length, "    $IncludeLine`r`n")
}
function Remove-Include($text) {
  return [regex]::Replace($text, '(?m)^[ \t]*include mercari-demo\.conf;[^\r\n]*\r?\n', '')
}

# ---------- 0. 检查环境 ----------
Write-Step '检查环境'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw '请用“以管理员身份运行”的 PowerShell 执行本脚本' }

if (-not $NginxDir) {
  $p = Get-Process nginx -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -First 1
  if (-not $p) { throw '没有检测到正在运行的 nginx，请用 -NginxDir 指定 nginx 安装目录' }
  $NginxDir = Split-Path -Parent $p.Path
}
if (-not (Test-Path "$NginxDir\nginx.exe")) { throw "未找到 $NginxDir\nginx.exe" }
if (-not $NginxConf) { $NginxConf = Join-Path $NginxDir 'conf\nginx.conf' }
if (-not (Test-Path $NginxConf)) { throw "未找到 nginx 配置 $NginxConf" }
$ConfDir  = Split-Path -Parent $NginxConf
$SiteConf = Join-Path $ConfDir 'mercari-demo.conf'
$LocConf  = Join-Path $ConfDir 'mercari-locations.conf'
$running  = [bool](Get-Process nginx -ErrorAction SilentlyContinue)
Write-Host "nginx 目录：$NginxDir"
Write-Host "nginx 配置：$NginxConf（运行中：$running）"

# ---------- 卸载 ----------
if ($Uninstall) {
  Write-Step '卸载'
  if (Get-Service mercari-demo -ErrorAction SilentlyContinue) {
    if (Test-Path $Nssm) { & $Nssm stop mercari-demo | Out-Null; & $Nssm remove mercari-demo confirm | Out-Null }
    else { Stop-Service mercari-demo -Force; sc.exe delete mercari-demo | Out-Null }
    Write-Host '已删除服务 mercari-demo'
  }
  Copy-Item $NginxConf "$NginxConf.$(Get-Date -Format yyyyMMddHHmmss).bak"
  Write-NoBom $NginxConf (Remove-Include ([IO.File]::ReadAllText($NginxConf)))
  Remove-Item $SiteConf, $LocConf -ErrorAction SilentlyContinue -Confirm:$false
  if ((Invoke-Nginx @('-t')) -eq 0 -and $running) { [void](Invoke-Nginx @('-s', 'reload')) }
  Write-Host "`n卸载完成（程序目录 $AppDir 与图片缓存 $NginxDir\cache\mercari_img 保留，可手动删除）" -ForegroundColor Green
  return
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw '未找到 node，请先安装 Node.js 18+' }
$ver = [int]((& $node -v).TrimStart('v').Split('.')[0])
if ($ver -lt 18) { throw "Node 版本过低（v$ver），需要 18+" }
if (-not (Test-Path $Nssm)) { throw "未找到 $Nssm，请先下载 NSSM" }
if (($SslCert -and -not $SslKey) -or ($SslKey -and -not $SslCert)) { throw '-SslCert 和 -SslKey 要同时提供' }
foreach ($f in @($SslCert, $SslKey) | Where-Object { $_ }) { if (-not (Test-Path $f)) { throw "证书文件不存在：$f" } }
Write-Host "node：$node（v$ver）"

# 端口占用检查（被我们自己的旧服务占用不算）
$own = Get-Service mercari-demo -ErrorAction SilentlyContinue
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy -and -not $own) { throw "端口 $Port 已被占用（PID $($busy[0].OwningProcess)），请用 -Port 换一个" }

# 同域名是否已被其他站点使用
$others = Get-ChildItem $ConfDir -Recurse -Include *.conf | Where-Object { $_.FullName -notin @($SiteConf, $LocConf) } |
  Select-String -Pattern ("server_name[^;]*\b" + [regex]::Escape($Domain) + "\b") -List
if ($others) { Write-Warning "域名 $Domain 已出现在：$($others.Path -join ', ')，可能与新站点冲突（nginx -t 会提示 conflicting server name）" }

# ---------- 1. 复制程序 ----------
Write-Step "复制程序到 $AppDir"
New-Item -ItemType Directory -Force "$AppDir\logs" | Out-Null
foreach ($f in 'server.js', 'mercari.js', 'account.js', 'store.js', 'migrate.js', 'oauth.js', 'admin.js', 'rate.js', 'recommend.js', 'fees.js', 'manage.js', 'index.html', 'admin.html', 'package.json') { Copy-Item (Join-Path $src $f) $AppDir -Force }

Write-Step '测试服务器能否访问 Mercari'
Push-Location $AppDir
$ErrorActionPreference = 'Continue'
try { & $node mercari.js 'test' *> "$AppDir\logs\selftest.log" } finally { Pop-Location; $ErrorActionPreference = 'Stop' }
if ($LASTEXITCODE -ne 0) { throw "无法访问 Mercari（详情见 $AppDir\logs\selftest.log），请检查服务器网络" }
Write-Host 'OK'

# ---------- 2. Node 注册为 Windows 服务 ----------
Write-Step '注册 Node 服务 mercari-demo'
if ($own) { & $Nssm stop mercari-demo | Out-Null; & $Nssm remove mercari-demo confirm | Out-Null }
& $Nssm install mercari-demo $node server.js | Out-Null
& $Nssm set mercari-demo AppDirectory $AppDir | Out-Null
if (-not $PublicUrl) { $PublicUrl = $(if ($SslCert) { "https://$Domain" } else { "http://$Domain" }) }
$envVars = @("HOST=127.0.0.1", "PORT=$Port", "RATE=$Rate", "RATE_LIMIT=$RateLimit", "NODE_ENV=production", "DATA_DIR=$AppDir\data", "PUBLIC_URL=$PublicUrl")
$oauthVars = [ordered]@{ GOOGLE_CLIENT_ID = $GoogleClientId; GOOGLE_CLIENT_SECRET = $GoogleClientSecret; WECHAT_APPID = $WechatAppId; WECHAT_SECRET = $WechatSecret
  WECHAT_MP_APPID = $WechatMpAppId; WECHAT_MP_SECRET = $WechatMpSecret; WECHAT_MP_VERIFY = $WechatMpVerify }
foreach ($k in $oauthVars.Keys) { if ($oauthVars[$k]) { $envVars += "$k=$($oauthVars[$k])" } }
& $Nssm set mercari-demo AppEnvironmentExtra @envVars | Out-Null
& $Nssm set mercari-demo AppStdout "$AppDir\logs\out.log" | Out-Null
& $Nssm set mercari-demo AppStderr "$AppDir\logs\err.log" | Out-Null
& $Nssm set mercari-demo AppRotateFiles 1 | Out-Null
& $Nssm set mercari-demo AppRotateBytes 10485760 | Out-Null
& $Nssm set mercari-demo AppExit Default Restart | Out-Null
& $Nssm set mercari-demo AppRestartDelay 3000 | Out-Null
& $Nssm set mercari-demo Start SERVICE_AUTO_START | Out-Null
& $Nssm set mercari-demo Description 'Mercari search demo (Node)' | Out-Null
& $Nssm start mercari-demo | Out-Null
Start-Sleep 3
Write-Host "Node 服务：$(Test-Http "http://127.0.0.1:$Port/" "127.0.0.1")"

# ---------- 3. 生成站点配置 ----------
Write-Step "生成 nginx 站点配置（$Domain）"
$site = [IO.File]::ReadAllText((Join-Path $here 'mercari-demo.conf'), [Text.Encoding]::UTF8)
$site = $site.Replace('__DOMAIN__', $Domain).Replace('__PORT__', "$Port").Replace('__LISTEN__', "$Listen")
if ($SslCert) {
  $c = $SslCert.Replace('\', '/'); $k = $SslKey.Replace('\', '/')
  $ssl = @"
server {
    listen 443 ssl;
    server_name $Domain;
    ssl_certificate      "$c";
    ssl_certificate_key  "$k";
    ssl_protocols        TLSv1.2 TLSv1.3;
    access_log logs/mercari-demo.access.log;
    error_log  logs/mercari-demo.error.log warn;
    include mercari-locations.conf;
}
"@
  # 有 HTTPS 时 80 端口只做跳转
  $site = $site.Replace('#__SSL_SERVER__', $ssl).Replace('#__HTTP_BODY__', '    location / { return 301 https://$host$request_uri; }')
} else {
  $site = $site.Replace('#__SSL_SERVER__', '').Replace('#__HTTP_BODY__', '    include mercari-locations.conf;')
}

# 备份 → 写入 → 检查 → 失败回滚
$stamp  = Get-Date -Format yyyyMMddHHmmss
$backup = "$NginxConf.$stamp.bak"
Copy-Item $NginxConf $backup
$hadSite = Test-Path $SiteConf
if ($hadSite) { Copy-Item $SiteConf "$SiteConf.$stamp.bak" }
New-Item -ItemType Directory -Force (Join-Path $NginxDir 'cache\mercari_img'), (Join-Path $NginxDir 'html\.well-known\acme-challenge') | Out-Null
Write-NoBom $SiteConf $site
Write-NoBom $LocConf ([IO.File]::ReadAllText((Join-Path $here 'mercari-locations.conf'), [Text.Encoding]::UTF8))
Write-NoBom $NginxConf (Add-Include ([IO.File]::ReadAllText($NginxConf)))
Write-Host "已备份原配置：$backup"

Write-Step 'nginx -t 检查配置'
if ((Invoke-Nginx @('-t')) -ne 0) {
  Copy-Item $backup $NginxConf -Force
  if ($hadSite) { Copy-Item "$SiteConf.$stamp.bak" $SiteConf -Force } else { Remove-Item $SiteConf, $LocConf -Confirm:$false }
  throw '配置检查失败，已回滚 nginx 配置（Node 服务已安装，可修正后重新运行）'
}

# ---------- 4. 平滑重载 ----------
if ($running) {
  Write-Step 'nginx -s reload（不中断已有站点）'
  if ((Invoke-Nginx @('-s', 'reload')) -ne 0) { throw 'reload 失败，请手动重启 nginx（配置已通过检查）' }
  Start-Sleep 2
} else {
  Write-Warning 'nginx 当前未运行，请按你原来的方式启动 nginx 后再访问'
}

# ---------- 5. 验证 ----------
Write-Step '验证'
if ($running) {
  $scheme = if ($SslCert) { 'https' } else { 'http' }
  $port2 = if ($SslCert) { 443 } else { $Listen }
  Write-Host "首页：  $(Test-Http "${scheme}://127.0.0.1:$port2/" $Domain)"
  Write-Host "搜索：  $(Test-Http "${scheme}://127.0.0.1:$port2/api/search?cat=anime" $Domain)"
}

Write-Host "`n完成！访问 $(if ($SslCert) { 'https' } else { 'http' })://$Domain/" -ForegroundColor Green
Write-Host "Node 日志：$AppDir\logs\    nginx 日志：$NginxDir\logs\mercari-demo.*.log"
Write-Host "如需卸载：.\install.ps1 -Domain $Domain -Uninstall"
