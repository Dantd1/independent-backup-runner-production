param(
  [Parameter(Mandatory=$true)][string]$Directory,
  [Parameter(Mandatory=$true)][string]$Approval,
  [Parameter(Mandatory=$true)][ValidateSet('github','supabase','cloudflare')][string]$Provider,
  [Parameter(Mandatory=$true)][string[]]$Names
)
$ErrorActionPreference = 'Stop'
$installerDirectory = [IO.Path]::GetFullPath($Directory).TrimEnd('\')
$installerApproval = [IO.Path]::GetFullPath($Approval)
$installerNode = (Get-Command node -ErrorAction Stop).Source
$installerScript = Join-Path $installerDirectory 'runtime\scripts\backup\production-candidate\deployment\install-run.mjs'
$installerJournal = Join-Path $installerDirectory ('install-inputs-' + $Provider + '.jsonl')
if (Test-Path -LiteralPath $installerJournal) { throw 'Registro ja existe. Confira o estado com o Codex; nao repita.' }
& $installerNode $installerScript 'check-input-approval' $installerDirectory $installerApproval $Provider ($Names -join ',')
if ($LASTEXITCODE -ne 0) { throw 'Autorizacao/cofre/arquivos pendentes. Nenhuma entrada protegida foi solicitada.' }
function Read-InstallerHidden([string]$Label) {
  $installerSecure = Read-Host $Label -AsSecureString
  $installerPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($installerSecure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($installerPointer) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($installerPointer); $installerSecure.Dispose() }
}
$installerValues = @{}
$installerAdmin = $null
try {
  foreach ($installerName in $Names) {
    if ($installerName -notmatch '^[A-Z][A-Z0-9_]{1,80}$') { throw 'Nome invalido.' }
    $installerValues[$installerName] = Read-InstallerHidden ('Valor recuperado de ' + $installerName + ' (somente nesta janela)')
  }
  $installerAdminName = if ($Provider -eq 'supabase') { 'SUPABASE_ACCESS_TOKEN' } elseif ($Provider -eq 'cloudflare') { 'CLOUDFLARE_API_TOKEN' } else { $null }
  $installerInfo = New-Object Diagnostics.ProcessStartInfo
  $installerInfo.FileName = $installerNode
  $installerArgs = @($installerScript, 'apply-inputs', $installerDirectory, $installerApproval, $installerJournal)
  $installerInfo.Arguments = ($installerArgs | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $installerInfo.UseShellExecute = $false
  $installerInfo.CreateNoWindow = $true
  $installerInfo.RedirectStandardInput = $true
  $installerInfo.RedirectStandardOutput = $true
  $installerInfo.RedirectStandardError = $true
  $installerInfo.StandardInputEncoding = New-Object Text.UTF8Encoding($false)
  if ($installerAdminName -and -not $installerInfo.EnvironmentVariables[$installerAdminName]) {
    $installerAdmin = Read-InstallerHidden ('Sessao administrativa local ' + $installerAdminName + ' (nunca vai para o runner)')
    $installerInfo.EnvironmentVariables[$installerAdminName] = $installerAdmin
  }
  $installerProcess = New-Object Diagnostics.Process
  $installerProcess.StartInfo = $installerInfo
  [void]$installerProcess.Start()
  $installerMaterials = @{}
  $installerMaterials[$Provider] = $installerValues
  $installerProcess.StandardInput.WriteLine(($installerMaterials | ConvertTo-Json -Compress -Depth 8))
  $installerProcess.StandardInput.Close()
  $installerResult = $installerProcess.StandardOutput.ReadToEnd()
  [void]$installerProcess.StandardError.ReadToEnd()
  $installerProcess.WaitForExit()
  Write-Output $installerResult
  if ($installerProcess.ExitCode -ne 0) { Write-Output 'Parou. Avise ao Codex e nao repita; o registro precisa de inspecao.' }
} catch {
  Write-Output 'Instalacao nao concluida. Detalhes protegidos suprimidos; confira o registro antes de repetir.'
} finally {
  $installerValues.Clear()
  $installerAdmin = $null
  if ($installerProcess) { $installerProcess.Dispose() }
}
