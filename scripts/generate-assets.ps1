Add-Type -AssemblyName System.Drawing
$source = "D:\mModel\mcodex\website\assets\store-icon.png"
$destDir = "D:\mModel\mcodex\apps\desktop\build\appx\assets"

if (!(Test-Path $destDir)) {
    New-Item -ItemType Directory -Path $destDir
}

$sizes = @(
    @{n="StoreLogo.png"; w=50; h=50},
    @{n="Square44x44Logo.png"; w=44; h=44},
    @{n="Square150x150Logo.png"; w=150; h=150},
    @{n="Wide310x150Logo.png"; w=310; h=150},
    @{n="Square310x310Logo.png"; w=310; h=310},
    @{n="SplashScreen.png"; w=620; h=300},

    @{n="StoreLogo.scale-200.png"; w=100; h=100},
    @{n="Square44x44Logo.scale-200.png"; w=88; h=88},
    @{n="Square150x150Logo.scale-200.png"; w=300; h=300},
    @{n="Wide310x150Logo.scale-200.png"; w=620; h=300},
    @{n="Square310x310Logo.scale-200.png"; w=620; h=620},
    @{n="SplashScreen.scale-200.png"; w=1240; h=600}
)

$srcImg = [System.Drawing.Image]::FromFile($source)
foreach ($s in $sizes) {
    $w = $s["w"]
    $h = $s["h"]
    $name = $s["n"]

    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

    # Clear with a transparent background (or the theme color)
    $g.Clear([System.Drawing.Color]::Transparent)

    if ($w -ne $h) {
        # "Contain" logic: ensure the icon fits entirely inside the rectangle
        # We also add a small bit of padding (80% of the smaller dimension)
        $targetDim = [Math]::Min($w, $h) * 0.85
        $ratio = $targetDim / [Math]::Max($srcImg.Width, $srcImg.Height)

        $newW = $srcImg.Width * $ratio
        $newH = $srcImg.Height * $ratio
        $posX = ($w - $newW) / 2
        $posY = ($h - $newH) / 2
        $g.DrawImage($srcImg, $posX, $posY, $newW, $newH)
    } else {
        # Square icons can fill the space but look better with slight padding
        $padding = $w * 0.05
        $drawSize = $w - ($padding * 2)
        $g.DrawImage($srcImg, $padding, $padding, $drawSize, $drawSize)
    }

    $destPath = Join-Path $destDir $name
    $bmp.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
    Write-Host "Generated (Contain): $destPath"
}
$srcImg.Dispose()
