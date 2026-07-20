<?php
require_once 'db.php';

// Simple authentication (Change these!)
$admin_user = 'admin';
$admin_pass = 'codenoker2026';

if (!isset($_SERVER['PHP_AUTH_USER']) || $_SERVER['PHP_AUTH_USER'] !== $admin_user || $_SERVER['PHP_AUTH_PW'] !== $admin_pass) {
    header('WWW-Authenticate: Basic realm="CodeNoker Admin"');
    header('HTTP/1.0 401 Unauthorized');
    die('Unauthorized');
}

// Get stats
$total_visits = $db->query("SELECT COUNT(*) FROM analytics WHERE event_type = 'visit'")->fetchColumn();
$total_downloads = $db->query("SELECT COUNT(*) FROM analytics WHERE event_type = 'download'")->fetchColumn();
$recent_events = $db->query("SELECT * FROM analytics ORDER BY created_at DESC LIMIT 50")->fetchAll();
$downloads_per_day = $db->query("SELECT DATE(created_at) as date, COUNT(*) as count FROM analytics WHERE event_type = 'download' GROUP BY DATE(created_at) ORDER BY date DESC")->fetchAll();
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>CodeNoker Analytics Dashboard</title>
    <style>
        body { background: #0a0a0a; color: #eee; font-family: sans-serif; padding: 40px; }
        .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 20px; margin-bottom: 40px; }
        .stat-card { background: #141414; padding: 30px; border-radius: 12px; border: 1px solid #333; text-align: center; }
        .stat-card h2 { margin: 0; color: #ff7e33; font-size: 2.5rem; }
        .stat-card p { margin: 10px 0 0; color: #888; text-transform: uppercase; font-size: 0.8rem; letter-spacing: 1px; }
        table { width: 100%; border-collapse: collapse; background: #141414; border-radius: 12px; overflow: hidden; }
        th, td { padding: 15px; text-align: left; border-bottom: 1px solid #222; }
        th { background: #1a1a1a; color: #ff7e33; font-size: 0.9rem; }
        tr:hover { background: #1d1d1d; }
        .type-visit { color: #888; }
        .type-download { color: #00ffaa; font-weight: bold; }
    </style>
</head>
<body>
    <div style="margin-bottom: 20px; font-size: 14px;">
        <a href="admin.php" style="color: #ff7e33; font-weight: bold; text-decoration: none; margin-right: 20px;">Analytics Dashboard</a>
        <a href="admin_emails.php" style="color: #888; text-decoration: none;">Email Subscribers</a>
    </div>
    <h1>CodeNoker Dashboard</h1>

    <div class="stats-grid">
        <div class="stat-card">
            <h2><?php echo $total_visits; ?></h2>
            <p>Total Website Visits</p>
        </div>
        <div class="stat-card">
            <h2><?php echo $total_downloads; ?></h2>
            <p>Total Downloads</p>
        </div>
    </div>

    <h3>Recent Activity</h3>
    <table>
        <thead>
            <tr>
                <th>Time</th>
                <th>Event</th>
                <th>IP Address</th>
                <th>Page Path</th>
            </tr>
        </thead>
        <tbody>
            <?php foreach ($recent_events as $event): ?>
            <tr>
                <td><?php echo $event['created_at']; ?></td>
                <td class="type-<?php echo $event['event_type']; ?>"><?php echo strtoupper($event['event_type']); ?></td>
                <td><?php echo $event['ip_address']; ?></td>
                <td><?php echo $event['page_path']; ?></td>
            </tr>
            <?php endforeach; ?>
        </tbody>
    </table>
</body>
</html>
