<?php
/**
 * CodeNoker Backend - API Endpoint
 * Handles Trial Initialization and Status Checks
 */
require_once 'db.php';
header('Content-Type: application/json');

$action = $_GET['action'] ?? '';
$mid = $_GET['machine_id'] ?? '';

if (!$mid) {
    echo json_encode(['error' => 'Missing machine_id']);
    exit;
}

// 1. Initialize Machine / Start Trial
if ($action === 'init') {
    $stmt = $db->prepare("SELECT id FROM licenses WHERE machine_id = ?");
    $stmt->execute([$mid]);
    $row = $stmt->fetch();

    if (!$row) {
        // First time installation: Start 3-day trial
        $stmt = $db->prepare("INSERT INTO licenses (machine_id, status, trial_start) VALUES (?, 'trial', NOW())");
        $stmt->execute([$mid]);
    }
    echo json_encode(['status' => 'ok']);
    exit;
}

// 2. Check License Status
if ($action === 'status') {
    $stmt = $db->prepare("SELECT status, trial_start, activated_at FROM licenses WHERE machine_id = ?");
    $stmt->execute([$mid]);
    $row = $stmt->fetch();

    if (!$row) {
        echo json_encode(['status' => 'not_found', 'activated' => false, 'trial_valid' => false]);
        exit;
    }

    $trial_days = 3;
    $trial_start_time = strtotime($row['trial_start']);
    $trial_end_time = $trial_start_time + ($trial_days * 86400);
    $is_trial_valid = time() < $trial_end_time;

    if ($row['status'] === 'active') {
        echo json_encode([
            'activated' => true,
            'status' => 'active',
            'activated_at' => $row['activated_at']
        ]);
    } else {
        $days_left = max(0, ceil(($trial_end_time - time()) / 86400));
        echo json_encode([
            'activated' => false,
            'status' => 'trial',
            'trial_valid' => $is_trial_valid,
            'days_left' => (int)$days_left
        ]);
    }
    exit;
}

echo json_encode(['error' => 'Invalid action']);
