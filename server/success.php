<?php
$mid = $_GET['machine_id'] ?? '';
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Purchase Successful</title>
    <style>
        body { background: #0f0f0f; color: #e0e0e0; font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
        .container { background: #1a1a1a; padding: 40px; border-radius: 12px; border: 1px solid #333; text-align: center; }
        h1 { color: #00ffaa; }
        .btn { background: #333; color: white; border: none; padding: 10px 20px; border-radius: 6px; cursor: pointer; text-decoration: none; display: inline-block; margin-top: 20px; border: 1px solid #444; }
    </style>
</head>
<body>

<div class="container">
    <h1>Payment Successful!</h1>
    <p>Thank you for purchasing CodeNoker.</p>
    <p>Your license for machine <strong><?php echo htmlspecialchars($mid); ?></strong> is now active.</p>
    <p>You can now close this window and click <b>"I already paid"</b> in the application.</p>

    <a href="#" onclick="window.close(); return false;" class="btn">Close Window</a>
</div>

</body>
</html>
