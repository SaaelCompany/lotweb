<?php
declare(strict_types=1);

$raw = stream_get_contents(STDIN);
$data = json_decode($raw ?: "", true);
if (!is_array($data)) {
    fwrite(STDERR, "bad request\n");
    exit(1);
}

$to = (string) ($data["to"] ?? "");
$subject = (string) ($data["subject"] ?? "");
$text = (string) ($data["text"] ?? "");
$from = (string) ($data["from"] ?? "");

if (!preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/', $to)) {
    fwrite(STDERR, "bad address\n");
    exit(1);
}
if (!preg_match('/^LotVPN <noreply@([A-Za-z0-9.-]+)>$/', $from, $match)) {
    fwrite(STDERR, "bad sender\n");
    exit(1);
}
if ($subject === "" || $text === "" || preg_match('/[\r\n]/', $subject . $from . $to)) {
    fwrite(STDERR, "bad header\n");
    exit(1);
}

$encoded = "=?UTF-8?B?" . base64_encode($subject) . "?=";
$headers = "From: {$from}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n";
$ok = mail($to, $encoded, $text, $headers, "-fnoreply@{$match[1]}");
if (!$ok) {
    fwrite(STDERR, "mail() failed\n");
    exit(1);
}
