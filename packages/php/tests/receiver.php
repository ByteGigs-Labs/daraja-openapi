<?php
// A tiny callback receiver for the tests: `php -S 127.0.0.1:PORT tests/receiver.php`.
// Stores each POST as a JSON line in $RECEIVER_LOG.
$log = getenv('RECEIVER_LOG');
$line = json_encode(['path' => parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH), 'body' => json_decode(file_get_contents('php://input'), true)]);
file_put_contents($log, $line . "\n", FILE_APPEND | LOCK_EX);
header('Content-Type: application/json');
echo '{"ResultCode":"0","ResultDesc":"Accepted"}';
