# 更新后重启 Node 服务（文件已手动复制到程序目录）
# 用法（管理员 PowerShell）：
#   cd C:\mercari-demo\deploy\windows   （或任意位置）
#   powershell -ExecutionPolicy Bypass -File .\re.ps1
# 只做：检查 Node 版本、校正服务的 node 路径和程序目录、重启服务、健康检查。
# 不复制文件，不修改环境变量（已有的 RATE、OAuth 等配置保持不变）。

[CmdletBinding()]
param(
  [string]$AppDir = 'C:\mercari-demo',
  [string]$Nssm   = 'C:\nssm\nssm.exe',
  [int]$Port      = 3000
)

$ErrorActionPreference = 'Stop'

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

# ---------- 1. Node ----------
Write-Step '检查 Node'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw '未找到 node，请先安装 Node.js 18+' }
$ver = [int]((& $node -v).TrimStart('v').Split('.')[0])
if ($ver -lt 18) { throw "Node 版本过低（v$ver），需要 18+" }
Write-Host "node：$node（v$ver）"

if (-not (Test-Path (Join-Path $AppDir 'server.js'))) { throw "程序目录缺少 server.js：$AppDir" }
foreach ($f in 'fees.js', 'recommend.js', 'manage.js') {
  if (-not (Test-Path (Join-Path $AppDir $f))) { throw "程序目录缺少 $f，请先复制新文件" }
}

# ---------- 2. 服务配置 ----------
Write-Step '检查服务 mercari-demo 的 node 路径和程序目录'
if (-not (Test-Path $Nssm)) { throw "未找到 $Nssm" }
& $Nssm status mercari-demo *> $null
if ($LASTEXITCODE -ne 0) { throw '服务 mercari-demo 不存在，请先运行 install.ps1 安装' }

$curApp = (& $Nssm get mercari-demo Application).Trim()
if ($curApp -ne $node) {
  Write-Host "服务的 node 路径为 $curApp，改为 $node"
  & $Nssm set mercari-demo Application $node | Out-Null
}
$curDir = (& $Nssm get mercari-demo AppDirectory).Trim()
if ($curDir -ne $AppDir) {
  Write-Host "服务的程序目录为 $curDir，改为 $AppDir"
  & $Nssm set mercari-demo AppDirectory $AppDir | Out-Null
}
Write-Host 'OK'

# ---------- 3. 重启 ----------
Write-Step '重启服务'
& $Nssm restart mercari-demo | Out-Null
Start-Sleep -Seconds 3
$state = (& $Nssm status mercari-demo).Trim()
Write-Host "服务状态：$state"
if ($state -ne 'SERVICE_RUNNING') {
  Write-Host '服务未正常运行，最近的错误日志：' -ForegroundColor Yellow
  Get-Content (Join-Path $AppDir 'logs\err.log') -Tail 30 -ErrorAction SilentlyContinue
  throw '服务启动失败'
}

# ---------- 4. 健康检查 ----------
Write-Step '健康检查'
$ok = $false
for ($i = 0; $i -lt 10 -and -not $ok; $i++) {
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:$Port/api/search?cat=anime" -UseBasicParsing -TimeoutSec 5
    $ok = ($r.StatusCode -eq 200)
  } catch { Start-Sleep -Seconds 2 }
}
if ($ok) {
  Write-Host "OK：http://127.0.0.1:$Port 正常响应" -ForegroundColor Green
} else {
  Write-Host '接口无响应，请查看日志：' -ForegroundColor Yellow
  Get-Content (Join-Path $AppDir 'logs\err.log') -Tail 30 -ErrorAction SilentlyContinue
  throw "健康检查失败（127.0.0.1:$Port）"
}

Write-Host "`n完成。日志：$AppDir\logs\out.log / err.log" -ForegroundColor Green
