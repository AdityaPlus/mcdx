<?php
require_once 'db.php';

// Simple authentication
$admin_user = 'admin';
$admin_pass = 'codenoker2026';

if (!isset($_SERVER['PHP_AUTH_USER']) || $_SERVER['PHP_AUTH_USER'] !== $admin_user || $_SERVER['PHP_AUTH_PW'] !== $admin_pass) {
    header('WWW-Authenticate: Basic realm="CodeNoker Admin"');
    header('HTTP/1.0 401 Unauthorized');
    die('Unauthorized');
}

// Handle notification actions
if (isset($_POST['action'])) {
    if ($_POST['action'] === 'notify' && isset($_POST['id'])) {
        $stmt = $db->prepare("UPDATE email_subscribers SET status = 'notified' WHERE id = ?");
        $stmt->execute([$_POST['id']]);
    } elseif ($_POST['action'] === 'notify_all') {
        $db->query("UPDATE email_subscribers SET status = 'notified' WHERE status = 'pending'");
    }
    header("Location: admin_emails.php");
    exit;
}

$subscribers = $db->query("SELECT * FROM email_subscribers ORDER BY created_at DESC")->fetchAll();
$pending_count = $db->query("SELECT COUNT(*) FROM email_subscribers WHERE status = 'pending'")->fetchColumn();
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Subscribers Management | CodeNoker</title>
    <style>
        body { background: #0a0a0a; color: #eee; font-family: sans-serif; padding: 40px; }
        .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 30px; }
        .btn { padding: 10px 20px; border-radius: 6px; border: none; font-weight: bold; cursor: pointer; text-decoration: none; display: inline-block; }
        .btn-primary { background: #ff7e33; color: #000; }
        .btn-ghost { background: #222; color: #eee; border: 1px solid #333; }
        .btn-mini { padding: 5px 10px; font-size: 12px; }
        table { width: 100%; border-collapse: collapse; background: #141414; border-radius: 12px; overflow: hidden; }
        th, td { padding: 15px; text-align: left; border-bottom: 1px solid #222; }
        th { background: #1a1a1a; color: #ff7e33; font-size: 0.9rem; }
        .status-pending { color: #ffcc00; font-size: 12px; font-weight: bold; }
        .status-notified { color: #00ffaa; font-size: 12px; font-weight: bold; }
        .nav-links { margin-bottom: 20px; }
        .nav-links a { color: #888; text-decoration: none; margin-right: 20px; font-size: 14px; }
        .nav-links a.active { color: #ff7e33; font-weight: bold; }
    </style>
</head>
<body>
    <div class="nav-links">
        <a href="admin.php">Analytics Dashboard</a>
        <a href="admin_emails.php" class="active">Email Subscribers</a>
    </div>

    <div class="header">
        <h1>Email Subscribers (<?php echo count($subscribers); ?>)</h1>
        <div>
            <?php if ($pending_count > 0): ?>
            <form method="POST" style="display:inline;">
                <input type="hidden" name="action" value="notify_all">
                <button type="submit" class="btn btn-primary">Mark All as Notified</button>
            </form>
            <?php endif; ?>
        </div>
    </div>

    <table>
        <thead>
            <tr>
                <th>Date</th>
                <th>Email Address</th>
                <th>Status</th>
                <th>Action</th>
            </tr>
        </thead>
        <tbody>
            <?php foreach ($subscribers as $sub): ?>
            <tr>
                <td><?php echo date('Y-m-d H:i', strtotime($sub['created_at'])); ?></td>
                <td><?php echo htmlspecialchars($sub['email']); ?></td>
                <td>
                    <span class="status-<?php echo $sub['status']; ?>">
                        <?php echo strtoupper($sub['status']); ?>
                    </span>
                </td>
                <td>
                    <?php if ($sub['status'] === 'pending'): ?>
                    <form method="POST" style="display:inline;">
                        <input type="hidden" name="action" value="notify">
                        <input type="hidden" name="id" value="<?php echo $sub['id']; ?>">
                        <button type="submit" class="btn btn-ghost btn-mini">Mark Notified</button>
                    </form>
                    <?php else: ?>
                    -
                    <?php endif; ?>
                </td>
            </tr>
            <?php endforeach; ?>
            <?php if (empty($subscribers)): ?>
            <tr><td colspan="4" style="text-align:center; color:#666;">No subscribers yet.</td></tr>
            <?php endif; ?>
        </tbody>
    </table>
</body>
</html>
