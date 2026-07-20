<?php
require_once 'db.php';

$type = $_GET['type'] ?? 'visit';
$path = $_GET['path'] ?? '/';
$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$ua = $_SERVER['HTTP_USER_AGENT'] ?? 'unknown';

if (!in_array($type, ['visit', 'download'])) {
    die('Invalid type');
}

try {
    $stmt = $db->prepare("INSERT INTO analytics (event_type, page_path, ip_address, user_agent) VALUES (?, ?, ?, ?)");
    $stmt->execute([$type, $path, $ip, $ua]);
    header('Access-Control-Allow-Origin: *');
    echo json_encode(['status' => 'success']);
} catch (Exception $e) {
    http_response_code(500);
    echo json_encode(['error' => $e->getMessage()]);
}
