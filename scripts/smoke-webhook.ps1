[CmdletBinding()]
param(
  [string] $BaseUrl         = "https://dunningengine.wisorainnovations.com",
  [string] $TenantId        = "a639ee8e-b42f-4cbd-8c93-5091b8bdd086",
  [Parameter(Mandatory = $true)]
  [string] $WebhookSecret,
  [string] $SignatureHeader = "x-signature-256"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$uri     = "$($BaseUrl.TrimEnd('/'))/api/webhooks/generic/$TenantId"
$eventId = "evt_smoke_" + [guid]::NewGuid().ToString("N")

$payloadObj = @{
  id         = $eventId
  type       = "invoice.payment_failed"
  created_at = (Get-Date).ToUniversalTime().ToString("o")
  data       = @{
    customer_id = "cus_smoke_001"
    invoice_id  = "inv_smoke_001"
    amount_due  = 4900
    currency    = "usd"
  }
}
$body = $payloadObj | ConvertTo-Json -Depth 5 -Compress

function Get-HmacSha256Hex {
  param(
    [Parameter(Mandatory = $true)] [string] $Secret,
    [Parameter(Mandatory = $true)] [string] $Message
  )

  $utf8      = [System.Text.Encoding]::UTF8
  $keyBytes  = $utf8.GetBytes($Secret)
  $msgBytes  = $utf8.GetBytes($Message)
  $hmac      = [System.Security.Cryptography.HMACSHA256]::new($keyBytes)

  try {
    $hashBytes = $hmac.ComputeHash($msgBytes)
    return ([System.BitConverter]::ToString($hashBytes) -replace "-", "").ToLowerInvariant()
  }
  finally {
    $hmac.Dispose()
  }
}

function Invoke-WebhookPost {
  param(
    [hashtable] $Headers,
    [string]    $JsonBody
  )

  try {
    $resp = Invoke-WebRequest -Method POST -Uri $uri -Headers $Headers -ContentType "application/json" -Body $JsonBody
    return [pscustomobject]@{
      StatusCode = [int]$resp.StatusCode
      Body       = [string]$resp.Content
    }
  }
  catch {
    $status = 0
    $text   = $_.Exception.Message

    if ($_.Exception.Response) {
      $status = [int]$_.Exception.Response.StatusCode
      try {
        $stream = $_.Exception.Response.GetResponseStream()
        if ($stream) {
          $reader = [System.IO.StreamReader]::new($stream)
          $text   = $reader.ReadToEnd()
          $reader.Dispose()
        }
      }
      catch {
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
          $text = $_.ErrorDetails.Message
        }
      }
    }

    return [pscustomobject]@{
      StatusCode = $status
      Body       = $text
    }
  }
}

$sig = Get-HmacSha256Hex -Secret $WebhookSecret -Message $body
$validHeaders = @{
  $SignatureHeader = "sha256=$sig"
  "x-event-id"     = $eventId
}

Write-Host "Event ID: $eventId" -ForegroundColor Cyan

# 1. Expect 202 (accepted & queued)
$r1 = Invoke-WebhookPost -Headers $validHeaders -JsonBody $body
Write-Host "[1] Initial POST -> $($r1.StatusCode) : $($r1.Body)"

# 2. Expect 200 (duplicate_ignored)
$r2 = Invoke-WebhookPost -Headers $validHeaders -JsonBody $body
Write-Host "[2] Duplicate POST -> $($r2.StatusCode) : $($r2.Body)"

# 3. Expect 401 (invalid/missing signature)
$badHeaders = @{
  $SignatureHeader = "sha256=0000000000000000000000000000000000000000000000000000000000000000"
  "x-event-id"     = $eventId
}
$r3 = Invoke-WebhookPost -Headers $badHeaders -JsonBody $body
Write-Host "[3] Invalid sig POST -> $($r3.StatusCode) : $($r3.Body)"