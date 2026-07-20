<?php
require_once 'db.php';

$mid = $_GET['machine_id'] ?? '';

if (!$mid) {
    die("Error: Machine ID is required to process purchase.");
}

// Fetch current status to show if they are already active
$stmt = $db->prepare("SELECT status FROM licenses WHERE machine_id = ?");
$stmt->execute([$mid]);
$license = $stmt->fetch();
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Upgrade CodeNoker</title>
    <style>
        body { background: #0f0f0f; color: #e0e0e0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
        .container { background: #1a1a1a; padding: 40px; border-radius: 12px; border: 1px solid #333; width: 400px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
        h1 { margin-top: 0; color: #fff; }
        p { color: #aaa; line-height: 1.5; }
        .machine-id { background: #000; padding: 12px; border-radius: 6px; font-family: monospace; border: 1px solid #444; margin: 20px 0; color: #00ffaa; word-break: break-all; }
        .price { font-size: 2.5em; font-weight: bold; margin: 20px 0; color: #fff; }
        .price span { font-size: 0.5em; color: #888; }
        .btn { background: #0078d4; color: white; border: none; padding: 14px 28px; border-radius: 6px; font-size: 1.1em; cursor: pointer; text-decoration: none; display: block; transition: background 0.2s; }
        .btn:hover { background: #0086f0; }
        .footer { margin-top: 30px; font-size: 0.85em; color: #555; }
    </style>
</head>
<body>

<div class="container">
    <h1>Get CodeNoker Pro</h1>
    <p>Unlock lifetime access and future updates for your current machine.</p>

    <div class="price">$29<span>.99 USD</span></div>

    <div class="machine-id">
        ID: <?php echo htmlspecialchars($mid); ?>
    </div>

    <?php if ($license && $license['status'] === 'active'): ?>
        <p style="color: #00ffaa;">This machine is already activated!</p>
        <a href="#" onclick="window.close(); return false;" class="btn">Return to App</a>
    <?php else: ?>
        <!-- For a real production site, this would link to Stripe Checkout or PayPal -->
        <form action="mock_checkout.php" method="POST">
            <input type="hidden" name="machine_id" value="<?php echo htmlspecialchars($mid); ?>">
            <button type="submit" class="btn">Buy with Card / PayPal</button>
        </form>
    <?php endif; ?>

    <div class="footer">
        Your license is bound to this Hardware ID.
    </div>
</div>

</body>
</html>
