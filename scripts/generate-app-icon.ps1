$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath {
  param([float]$X, [float]$Y, [float]$W, [float]$H, [float]$R)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $R * 2.0
  $path.AddArc($X, $Y, $d, $d, 180, 90)
  $path.AddArc($X + $W - $d, $Y, $d, $d, 270, 90)
  $path.AddArc($X + $W - $d, $Y + $H - $d, $d, $d, 0, 90)
  $path.AddArc($X, $Y + $H - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Render-IconPngBytes {
  param([int]$Size)
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $s = [float]$Size / 64.0
    $pad = 3.0 * $s
    $box = 58.0 * $s
    $radius = 15.0 * $s

    # Background rounded squircle
    $bgPath = New-RoundedRectPath -X $pad -Y $pad -W $box -H $box -R $radius
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      (New-Object System.Drawing.PointF((8.0 * $s), (4.0 * $s))),
      (New-Object System.Drawing.PointF((56.0 * $s), (60.0 * $s))),
      ([System.Drawing.Color]::FromArgb(255, 29, 37, 61)),
      ([System.Drawing.Color]::FromArgb(255, 10, 13, 23))
    )
    $g.FillPath($bgBrush, $bgPath)

    # Subtle top-left nebula glow clipped to squircle
    $g.SetClip($bgPath)
    $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $glowPath.AddEllipse(-6.0 * $s, -10.0 * $s, 54.0 * $s, 46.0 * $s)
    $glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
    $glowBrush.CenterColor = [System.Drawing.Color]::FromArgb(62, 130, 143, 255)
    $glowBrush.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 130, 143, 255))
    $g.FillPath($glowBrush, $glowPath)
    $glowBrush.Dispose()
    $glowPath.Dispose()
    $g.ResetClip()

    # Crisp glass rim stroke
    $rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      (New-Object System.Drawing.PointF((6.0 * $s), (4.0 * $s))),
      (New-Object System.Drawing.PointF((58.0 * $s), (60.0 * $s))),
      ([System.Drawing.Color]::FromArgb(110, 255, 255, 255)),
      ([System.Drawing.Color]::FromArgb(26, 130, 143, 255))
    )
    $rimPen = New-Object System.Drawing.Pen($rimBrush, [Math]::Max(1.0, 1.5 * $s))
    $g.DrawPath($rimPen, $bgPath)
    $rimPen.Dispose()
    $rimBrush.Dispose()
    $bgBrush.Dispose()
    $bgPath.Dispose()

    # Motion trail chevron (subtle echo)
    if ($Size -ge 24) {
      $trailPen = New-Object System.Drawing.Pen(
        [System.Drawing.Color]::FromArgb(90, 136, 178, 255),
        [Math]::Max(1.4, 4.2 * $s)
      )
      $trailPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
      $trailPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
      $trailPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
      $trailPts = [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF((14.0 * $s), (23.0 * $s))),
        (New-Object System.Drawing.PointF((23.0 * $s), (32.0 * $s))),
        (New-Object System.Drawing.PointF((14.0 * $s), (41.0 * $s)))
      )
      $g.DrawLines($trailPen, $trailPts)
      $trailPen.Dispose()
    }

    # Primary prompt chevron
    $accBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      (New-Object System.Drawing.PointF((18.0 * $s), (18.0 * $s))),
      (New-Object System.Drawing.PointF((48.0 * $s), (46.0 * $s))),
      ([System.Drawing.Color]::FromArgb(255, 142, 197, 255)),
      ([System.Drawing.Color]::FromArgb(255, 130, 143, 255))
    )
    $chevronPen = New-Object System.Drawing.Pen($accBrush, [Math]::Max(1.8, 4.8 * $s))
    $chevronPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $chevronPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $chevronPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $chevPts = [System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF((22.0 * $s), (21.5 * $s))),
      (New-Object System.Drawing.PointF((32.5 * $s), (32.0 * $s))),
      (New-Object System.Drawing.PointF((22.0 * $s), (42.5 * $s)))
    )
    $g.DrawLines($chevronPen, $chevPts)
    $chevronPen.Dispose()
    $accBrush.Dispose()

    # Smooth motion cursor pill
    $curX = 36.2 * $s
    $curY = 37.2 * $s
    $curW = 14.0 * $s
    $curH = [Math]::Max(2.0, 5.4 * $s)
    $curR = $curH / 2.0
    $curPath = New-RoundedRectPath -X $curX -Y $curY -W $curW -H $curH -R $curR
    $curBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 154, 239, 209))
    $g.FillPath($curBrush, $curPath)
    $curBrush.Dispose()
    $curPath.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()
    $ms.Dispose()
    return ,$bytes
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
}

function Write-MultiResIco {
  param([string]$OutPath, [int[]]$Sizes)
  $entries = New-Object System.Collections.ArrayList
  foreach ($sz in $Sizes) {
    $png = Render-IconPngBytes -Size $sz
    [void]$entries.Add([PSCustomObject]@{ Size = $sz; Bytes = [byte[]]$png })
  }

  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  # ICONDIR header: reserved(0), type(1=icon), count
  $bw.Write([uint16]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]$entries.Count)

  $offset = 6 + (16 * $entries.Count)
  foreach ($e in $entries) {
    $dim = if ($e.Size -ge 256) { [byte]0 } else { [byte]$e.Size }
    $bw.Write($dim)          # width
    $bw.Write($dim)          # height
    $bw.Write([byte]0)       # color palette
    $bw.Write([byte]0)       # reserved
    $bw.Write([uint16]1)     # color planes
    $bw.Write([uint16]32)    # bits per pixel
    $bw.Write([uint32]$e.Bytes.Length)
    $bw.Write([uint32]$offset)
    $offset += $e.Bytes.Length
  }
  foreach ($e in $entries) {
    $bw.Write([byte[]]$e.Bytes)
  }
  $bw.Flush()
  [System.IO.File]::WriteAllBytes($OutPath, $ms.ToArray())
  $bw.Dispose()
  $ms.Dispose()
}

$root = Split-Path -Parent $PSScriptRoot
$sizes = @(16, 24, 32, 48, 64, 128, 256)
$targets = @(
  (Join-Path $root 'src-tauri\icons\icon.ico'),
  (Join-Path $root 'src\app.ico')
)
foreach ($t in $targets) {
  Write-MultiResIco -OutPath $t -Sizes $sizes
  $info = Get-Item $t
  Write-Host "Generated $($info.FullName) ($($info.Length) bytes, $($sizes.Count) sizes)"
}
