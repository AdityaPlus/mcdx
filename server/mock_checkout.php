<?php
require_once 'db.php';

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $mid = $_POST['machine_id'] ?? '';

    if ($mid) {
        // In a real flow, you would verify payment success here first

        $stmt = $db->prepare("UPDATE licenses SET status = 'active', activated_at = NOW() WHERE machine_id = ?");
        $stmt->execute([$mid]);

        // Redirect to a success page
        header("Location: success.php?machine_id=" . urlencode($mid));
        exit;
    }
}

die("Invalid request.");
