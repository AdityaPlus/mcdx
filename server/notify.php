<?php
require_once 'db.php';

header('Content-Type: application/json');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed']);
    exit;
}

$data = json_decode(file_get_contents('php://input'), true);
$email = $data['email'] ?? '';

if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
    http_response_code(400);
    echo json_encode(['error' => 'Invalid email address']);
    exit;
}

try {
    $stmt = $db->prepare("INSERT INTO email_subscribers (email) VALUES (?) ON DUPLICATE KEY UPDATE id=id");
    $stmt->execute([$email]);
    echo json_encode(['success' => true, 'message' => 'Thank you! We will notify you soon.']);
} catch (Exception $e) {
    http_response_code(500);
    echo json_encode(['error' => 'Server error, please try again later.']);
}
